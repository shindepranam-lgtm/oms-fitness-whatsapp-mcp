import crypto from "node:crypto";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const PORT = Number(process.env.PORT || 8080);
const GRAPH_API_VERSION = process.env.META_GRAPH_VERSION || "v21.0";
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || "";
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || "";

function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizePhone(raw) {
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  throw new Error(
    "Invalid phone number. Provide a 10-digit Indian mobile number or E.164 digits without '+'."
  );
}

async function callWhatsAppCloudApi(payload) {
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error(
      "Server missing WHATSAPP_TOKEN or WHATSAPP_PHONE_NUMBER_ID in Railway Variables."
    );
  }

  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = data?.error?.message || `Meta API error (HTTP ${res.status})`;
    const errCode = data?.error?.code ? ` [code ${data.error.code}]` : "";
    throw new Error(`${errMsg}${errCode}`);
  }
  return data;
}

function createMcpServer() {
  const server = new McpServer({
    name: "oms-fitness-whatsapp-business-mcp",
    version: "1.1.0",
  });

  server.tool(
    "send_whatsapp_text",
    "Send a plain-text WhatsApp Business message via Meta Cloud API (for active 24-hour customer reply windows).",
    {
      to: z.string().describe("Recipient mobile number (e.g., '919743652441' or '9743652441')"),
      body: z.string().min(1).max(4096).describe("Plain-text message body"),
    },
    async ({ to, body }) => {
      const normalized = normalizePhone(to);
      const result = await callWhatsAppCloudApi({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalized,
        type: "text",
        text: { preview_url: false, body },
      });

      const msgId = result?.messages?.[0]?.id || "unknown";
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: "SENT", type: "text", to: normalized, message_id: msgId }),
          },
        ],
      };
    }
  );

  server.tool(
    "send_whatsapp_image",
    "Send an image/flyer with optional caption via WhatsApp Business Cloud API (requires a public HTTPS image URL; works inside active 24-hour customer reply windows).",
    {
      to: z.string().describe("Recipient mobile number (e.g., '919743652441' or '9743652441')"),
      image_url: z.string().url().describe("Publicly accessible HTTPS URL of the JPG/PNG flyer"),
      caption: z.string().max(1024).optional().describe("Optional message caption below the image"),
    },
    async ({ to, image_url, caption }) => {
      const normalized = normalizePhone(to);
      const imageObj = { link: image_url };
      if (caption) imageObj.caption = caption;

      const result = await callWhatsAppCloudApi({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalized,
        type: "image",
        image: imageObj,
      });

      const msgId = result?.messages?.[0]?.id || "unknown";
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: "SENT", type: "image", to: normalized, message_id: msgId }),
          },
        ],
      };
    }
  );

  server.tool(
    "send_whatsapp_template",
    "Send a Meta-approved WhatsApp Business template message (required for outbound messages outside the 24-hour window; supports optional image header).",
    {
      to: z.string().describe("Recipient mobile number (e.g., '919743652441' or '9743652441')"),
      template_name: z.string().min(1).describe("Exact approved Meta template name"),
      language_code: z.string().default("en").describe("Template language code (e.g., 'en' or 'en_US')"),
      header_image_url: z
        .string()
        .url()
        .optional()
        .describe("Optional public HTTPS image URL if the Meta template has an IMAGE header"),
      body_parameters: z
        .array(z.string())
        .optional()
        .describe("Ordered list of text values for {{1}}, {{2}}, ... placeholders in the template body"),
    },
    async ({ to, template_name, language_code, header_image_url, body_parameters }) => {
      const normalized = normalizePhone(to);
      const components = [];

      if (header_image_url) {
        components.push({
          type: "header",
          parameters: [{ type: "image", image: { link: header_image_url } }],
        });
      }

      if (body_parameters && body_parameters.length > 0) {
        components.push({
          type: "body",
          parameters: body_parameters.map((val) => ({ type: "text", text: val })),
        });
      }

      const templateObj = {
        name: template_name,
        language: { code: language_code || "en" },
      };
      if (components.length > 0) templateObj.components = components;

      const result = await callWhatsAppCloudApi({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalized,
        type: "template",
        template: templateObj,
      });

      const msgId = result?.messages?.[0]?.id || "unknown";
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "SENT",
              type: "template",
              to: normalized,
              template: template_name,
              message_id: msgId,
            }),
          },
        ],
      };
    }
  );

  return server;
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

app.get("/healthz", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "oms-fitness-whatsapp-business-mcp",
    version: "1.1.0",
    whatsapp_configured: Boolean(WHATSAPP_TOKEN && WHATSAPP_PHONE_NUMBER_ID),
    auth_configured: Boolean(MCP_AUTH_TOKEN),
  });
});

function checkAuth(req, res, next) {
  if (!MCP_AUTH_TOKEN) {
    return res.status(503).json({ error: "MCP_AUTH_TOKEN is not configured on the server." });
  }
  const pathToken = (req.params?.token || "").trim();
  const authHeader = req.headers.authorization || "";
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const provided = pathToken || bearerToken;
  if (!provided || !safeEqual(provided, MCP_AUTH_TOKEN)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

async function handleMcpPost(req, res) {
  try {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request error:", err?.message || "unknown error");
    if (!res.headersSent) {
      res.status(500).json({ error: "Internal MCP server error" });
    }
  }
}

app.post("/mcp", checkAuth, handleMcpPost);
app.post("/mcp/:token", checkAuth, handleMcpPost);

app.get(["/mcp", "/mcp/:token"], (_req, res) => {
  res.status(405).json({ error: "Method Not Allowed. Use POST /mcp for stateless MCP requests." });
});

app.delete(["/mcp", "/mcp/:token"], (_req, res) => {
  res.status(405).json({ error: "Method Not Allowed. Stateless server has no sessions to delete." });
});

const httpServer = app.listen(PORT, () => {
  console.log(`OM'S FITNESS WhatsApp Business MCP v1.1.0 listening on port ${PORT}`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    httpServer.close(() => process.exit(0));
  });
}
