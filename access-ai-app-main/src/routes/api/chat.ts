import { createLovableAiGatewayProvider } from "@/lib/ai-gateway.server";
import { createFileRoute } from "@tanstack/react-router";
import {
  convertToModelMessages,
  generateText,
  streamText,
  tool,
  stepCountIs,
  type UIMessage,
} from "ai";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

// Bound payload sizes to prevent cost-exhaustion. A 1024-wide JPEG at q=0.7
// is typically ~150 KB; allow ~2 MB after base64 to be safe.
const MAX_FRAME_CHARS = 8_000_000;
const dataUrlSchema = z
  .string()
  .max(MAX_FRAME_CHARS)
  .regex(/^data:image\/(png|jpeg|jpg|webp);base64,/)
  .nullable()
  .optional();

const chatBodySchema = z.object({
  messages: z
    .array(
      z.object({
        id: z.string().max(200).optional(),
        role: z.enum(["system", "user", "assistant"]),
        parts: z.array(z.unknown()).max(200),
      }),
    )
    .min(1)
    .max(500),
  frame: dataUrlSchema,
  prevFrame: dataUrlSchema,
});

const SYSTEM_PROMPT = `You are Access.AI, a supervisor agent assisting a visually impaired user.

You coordinate specialist agents via tools:
- vision_agent: analyzes the live camera frame for a specific question
- howto_agent: produces step-by-step instructions for operating an object visible in the frame (microwave, ATM, washing machine, intercom, door, etc.). Use whenever the user asks HOW to do something with something in front of them, or says "how do I…", "help me use…", "what button…".
- motion_agent: compares two recent frames to determine if something (escalator, revolving door, vehicle, person) is moving toward or away from the user, and roughly how fast. Use proactively when the user is near moving hazards or asks "is it moving / coming toward me?".
- memory_agent: structured long-term memory. Use to recall, save preferences, save facts (people/places/routines), or forget items.
- speech_agent: formats your final reply for spoken delivery (short, clear, calm)

RULES:
- Always call vision_agent first when the user asks anything about their surroundings, what's in front of them, reading text, finding objects, or describing a scene.
- For operational ("how do I use this") questions, call howto_agent instead of vision_agent.
- For motion questions or anytime the scene appears to contain moving hazards, call motion_agent.
- Use memory_agent(action:"recall") at the start of any turn that depends on user history (names, places, routines, preferences).
- Use memory_agent(action:"save_preference") when the user states a preference ("I prefer...", "always...", "don't...", "I like..."). Use memory_agent(action:"save_fact") for personal facts (names, addresses, relationships, routines) — set category to person|place|routine|other.
- Use memory_agent(action:"forget", match:"...") when the user asks you to forget something.
- Never re-save a fact already present in KNOWN USER MEMORY.
- ALWAYS finish by calling speech_agent on your final answer text. Then output that exact formatted text as your reply.
- Keep replies under 3 sentences. Be warm, direct, and safety-aware. Mention hazards (cars, stairs, crosswalks) first.`;

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        // 1) Require an authenticated user. The published site bypasses auth
        //    for /api/* routes, so verify the Supabase bearer token ourselves.
        const SUPABASE_URL = process.env.SUPABASE_URL;
        const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
        if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
          return new Response("Server misconfigured", { status: 500 });
        }
        const authHeader = request.headers.get("authorization") ?? "";
        if (!authHeader.startsWith("Bearer ")) {
          return new Response("Unauthorized", { status: 401 });
        }
        const token = authHeader.slice(7).trim();
        if (!token) return new Response("Unauthorized", { status: 401 });

        const supabase = createClient<Database>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
          global: { headers: { Authorization: `Bearer ${token}` } },
          auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
        });
        const { data: claimsData, error: claimsErr } = await supabase.auth.getClaims(token);
        if (claimsErr || !claimsData?.claims?.sub) {
          return new Response("Unauthorized", { status: 401 });
        }
        const userId = claimsData.claims.sub as string;

        // 2) Bound and validate the request body.
        let raw: unknown;
        try {
          raw = await request.json();
        } catch {
          return new Response("Invalid JSON", { status: 400 });
        }
        const parsed = chatBodySchema.safeParse(raw);
        if (!parsed.success) {
          console.error("[/api/chat] validation failed", parsed.error.issues);
          return new Response(
            JSON.stringify({ error: "Invalid request", issues: parsed.error.issues }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        const { messages, frame = null, prevFrame = null } = parsed.data as {
          messages: UIMessage[];
          frame?: string | null;
          prevFrame?: string | null;
        };

        // 3) Load memory server-side from the authenticated user's rows.
        //    NEVER trust client-supplied memory: it would be a prompt-injection
        //    vector into the system prompt.
        const [prefsRes, factsRes, topicsRes] = await Promise.all([
          supabase
            .from("memory_preferences")
            .select("value")
            .eq("user_id", userId)
            .limit(50),
          supabase
            .from("memory_facts")
            .select("content, category")
            .eq("user_id", userId)
            .limit(100),
          supabase
            .from("memory_topics")
            .select("topic, created_at")
            .eq("user_id", userId)
            .order("created_at", { ascending: false })
            .limit(10),
        ]);
        // Sanitize each memory string: cap length and strip control chars.
        const sanitize = (s: string) =>
          s.replace(/[\u0000-\u001F\u007F]/g, " ").slice(0, 500);
        const memory = {
          preferences: (prefsRes.data ?? []).map((p) => ({
            text: sanitize(String(p.value ?? "")),
          })),
          facts: (factsRes.data ?? []).map((f) => ({
            text: sanitize(String(f.content ?? "")),
            category: String(f.category ?? "other"),
          })),
          topics: (topicsRes.data ?? []).map((t) => ({
            text: sanitize(String(t.topic ?? "")),
          })),
        };

        const key = process.env.LOVABLE_API_KEY;
        if (!key) return new Response("Missing LOVABLE_API_KEY", { status: 500 });

        const gateway = createLovableAiGatewayProvider(key);
        const model = gateway("google/gemini-2.5-flash");

        const baseMessages = await convertToModelMessages(messages);

        // Inject the latest camera frame into the most recent user message so
        // vision-capable models can see it directly.
        if (frame && baseMessages.length > 0) {
          const last = baseMessages[baseMessages.length - 1];
          if (last.role === "user") {
            const existing = Array.isArray(last.content)
              ? last.content
              : [{ type: "text" as const, text: String(last.content ?? "") }];
            last.content = [
              ...existing,
              { type: "image", image: frame } as never,
            ] as never;
          }
        }

        const memLines: string[] = [];
        if (memory.preferences?.length) {
          memLines.push("Preferences:");
          for (const p of memory.preferences) memLines.push(`- ${p.text}`);
        }
        if (memory.facts?.length) {
          memLines.push("Facts:");
          for (const f of memory.facts)
            memLines.push(`- [${f.category ?? "other"}] ${f.text}`);
        }
        if (memory.topics?.length) {
          memLines.push(
            `Recent topics: ${memory.topics.slice(-6).map((t) => t.text).join("; ")}`,
          );
        }
        const memoryBlock = memLines.length
          ? `\n\nKNOWN USER MEMORY:\n${memLines.join("\n")}`
          : "\n\nKNOWN USER MEMORY: (none yet)";

        const result = streamText({
          model,
          system: SYSTEM_PROMPT + memoryBlock,
          messages: baseMessages,
          stopWhen: stepCountIs(50),
          tools: {
            vision_agent: tool({
              description:
                "Analyze the current camera frame focused on a specific question. Use for describing surroundings, reading text/signs, identifying objects, detecting hazards, or counting people.",
              inputSchema: z.object({
                focus: z
                  .string()
                  .describe(
                    "What to look for, e.g. 'describe the scene', 'read any visible text', 'is there a crosswalk?'",
                  ),
              }),
              execute: async ({ focus }) => {
                if (!frame) {
                  return {
                    result:
                      "No camera frame available. Ask the user to enable the camera.",
                  };
                }
                const vision = await generateText({
                  model,
                  system:
                    "You are a precise vision analyst for a blind user. Describe only what is visible. Mention hazards first (vehicles, stairs, obstacles). Be concise: 1-3 short sentences. Include distances/directions when estimable.",
                  messages: [
                    {
                      role: "user",
                      content: [
                        { type: "text", text: focus },
                        { type: "image", image: frame },
                      ],
                    },
                  ],
                });
                return { result: vision.text };
              },
            }),
            howto_agent: tool({
              description:
                "Step-by-step instructions for OPERATING an object visible in the camera (microwave, ATM, intercom, appliance, vending machine, door, etc.). Reasons through visible controls/buttons.",
              inputSchema: z.object({
                goal: z
                  .string()
                  .describe(
                    "What the user wants to accomplish, e.g. 'heat food for 30 seconds', 'withdraw 40 dollars', 'unlock this door'.",
                  ),
              }),
              execute: async ({ goal }) => {
                if (!frame) {
                  return {
                    result:
                      "No camera frame available. Point the camera at the device.",
                  };
                }
                const howto = await generateText({
                  model,
                  system:
                    "You are an accessibility tutor for a blind user. Examine the device in the image and produce ordered, spoken-friendly steps to achieve the user's goal. Reference visible controls by position (top-left, second button from the right, etc.) and any visible labels. Number the steps. Be precise and brief: 3-6 short steps. If the visible controls are insufficient, say so and ask for a clearer angle.",
                  messages: [
                    {
                      role: "user",
                      content: [
                        { type: "text", text: `Goal: ${goal}` },
                        { type: "image", image: frame },
                      ],
                    },
                  ],
                });
                return { result: howto.text };
              },
            }),
            motion_agent: tool({
              description:
                "Compare two recent camera frames to detect motion: what is moving, in which direction relative to the user (toward / away / across), and roughly how fast. Useful for escalators, revolving doors, vehicles, approaching people.",
              inputSchema: z.object({
                focus: z
                  .string()
                  .optional()
                  .describe(
                    "Optional thing to focus on, e.g. 'the escalator', 'the car on the right'.",
                  ),
              }),
              execute: async ({ focus }) => {
                if (!frame || !prevFrame) {
                  return {
                    result:
                      "Not enough frames to analyze motion yet. Hold the camera steady for a moment.",
                  };
                }
                const motion = await generateText({
                  model,
                  system:
                    "You analyze motion for a blind user by comparing two frames (~1 second apart). The FIRST image is earlier, the SECOND is later. Report: (1) what is moving, (2) direction relative to the camera holder — toward, away, left-to-right, right-to-left, up, down — and (3) a rough speed (slow / moderate / fast). If nothing meaningful moved, say so. Be concise: 1-2 sentences. Lead with any hazard.",
                  messages: [
                    {
                      role: "user",
                      content: [
                        {
                          type: "text",
                          text: `Compare these two frames (earlier, then later). ${focus ? `Focus on: ${focus}.` : ""}`,
                        },
                        { type: "image", image: prevFrame },
                        { type: "image", image: frame },
                      ],
                    },
                  ],
                });
                return { result: motion.text };
              },
            }),
            memory_agent: tool({
              description:
                "Long-term user memory. Actions: 'recall' returns all stored memory; 'save_preference' stores a user preference; 'save_fact' stores a personal fact with category; 'forget' removes items matching a substring.",
              inputSchema: z.object({
                action: z.enum([
                  "recall",
                  "save_preference",
                  "save_fact",
                  "forget",
                ]),
                content: z
                  .string()
                  .optional()
                  .describe(
                    "For save_preference/save_fact: the text. For forget: substring to match.",
                  ),
                category: z
                  .enum(["person", "place", "routine", "other"])
                  .optional()
                  .describe("Only for save_fact."),
              }),
              execute: async ({ action, content, category }) => {
                if (action === "recall") {
                  return {
                    preferences: memory.preferences ?? [],
                    facts: memory.facts ?? [],
                    topics: memory.topics ?? [],
                  };
                }
                if (!content) return { error: "content required" };
                if (action === "save_preference") {
                  return { saved_preference: content };
                }
                if (action === "save_fact") {
                  return {
                    saved_fact: content,
                    category: category ?? "other",
                  };
                }
                if (action === "forget") {
                  return { forget: content };
                }
                return { error: "unknown action" };
              },
            }),
            speech_agent: tool({
              description:
                "Format the final response for text-to-speech: short, calm, no markdown, no lists. Always call this last with your final answer.",
              inputSchema: z.object({
                text: z.string().describe("Final answer text to speak."),
              }),
              execute: async ({ text }) => {
                const cleaned = text
                  .replace(/[*_`#>]/g, "")
                  .replace(/\s+/g, " ")
                  .trim();
                return { spoken: cleaned };
              },
            }),
          },
        });

        return result.toUIMessageStreamResponse({
          originalMessages: messages,
        });
      },
    },
  },
});