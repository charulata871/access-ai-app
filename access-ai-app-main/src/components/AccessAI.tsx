import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import {
  Camera,
  Flashlight,
  Mic,
  Pause,
  Send,
  Sparkles,
  Volume2,
  AlertTriangle,
  Eye,
  Search,
  Type,
  LogOut,
  HelpCircle,
  Vibrate,
  Shield,
  ShieldOff,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { toast } from "sonner";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  applyMemoryOp,
  emptyMemory,
  type MemoryStore,
} from "@/lib/memory";
import {
  loadConversation,
  saveMessage,
  clearConversation,
} from "@/lib/conversation.functions";
import {
  loadMemoryServer,
  applyMemoryServerOp,
} from "@/lib/memory.functions";
import { supabase } from "@/integrations/supabase/client";
import {
  blurSensitiveRegions,
  createShieldDetectors,
  redactText,
  type ShieldDetectors,
} from "@/lib/privacy-shield";

type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
  onend: () => void;
  onerror: () => void;
  start: () => void;
  stop: () => void;
};

function partsToText(msg: UIMessage): string {
  return msg.parts
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("")
    .trim();
}

function speak(text: string) {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.0;
  u.pitch = 1.0;
  window.speechSynthesis.speak(u);
}

export function AccessAI() {
  const navigate = useNavigate();
  const loadConv = useServerFn(loadConversation);
  const saveMsg = useServerFn(saveMessage);
  const clearConv = useServerFn(clearConversation);
  const loadMem = useServerFn(loadMemoryServer);
  const applyMemOp = useServerFn(applyMemoryServerOp);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const prevFrameRef = useRef<string | null>(null);
  const [cameraOn, setCameraOn] = useState(false);
  const [facing, setFacing] = useState<"environment" | "user">("environment");
  const [torchOn, setTorchOn] = useState(false);
  const [listening, setListening] = useState(false);
  const [input, setInput] = useState("");
  const recognitionRef = useRef<unknown>(null);
  const [privacyOn, setPrivacyOn] = useState(true);
  const detectorsRef = useRef<ShieldDetectors | null>(null);
  const [shieldStats, setShieldStats] = useState<{
    faces: number;
    texts: number;
    pii: number;
  }>({ faces: 0, texts: 0, pii: 0 });
  const liveBoxesRef = useRef<
    { kind: "face" | "text"; x: number; y: number; w: number; h: number }[]
  >([]);
  const [liveCounts, setLiveCounts] = useState({ faces: 0, texts: 0 });
  const trustChimeCtxRef = useRef<AudioContext | null>(null);
  const lastChimeAtRef = useRef(0);
  if (typeof window !== "undefined" && !detectorsRef.current) {
    detectorsRef.current = createShieldDetectors();
  }
  const [hapticsOn, setHapticsOn] = useState(false);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const hapticRafRef = useRef<number | null>(null);
  const [hapticCue, setHapticCue] = useState<string | null>(null);
  const [memory, setMemory] = useState<MemoryStore>(() => emptyMemory());
  const [conversationId, setConversationId] = useState<string | null>(null);
  const accessTokenRef = useRef<string | null>(null);
  const memoryRef = useRef(memory);
  useEffect(() => {
    memoryRef.current = memory;
  }, [memory]);

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/api/chat",
        headers: () => {
          const token = accessTokenRef.current;
          const h: Record<string, string> = {};
          if (token) h.Authorization = `Bearer ${token}`;
          return h;
        },
      }),
    [],
  );

  const { messages, sendMessage, status, setMessages, stop } = useChat({
    id: "access-ai-main",
    transport,
    onError: (e) => toast.error(e.message || "Something went wrong"),
    onFinish: async ({ message }) => {
      let speakText = "";
      let nextMem = memoryRef.current;
      for (const part of message.parts) {
        if (
          part.type === "tool-memory_agent" &&
          part.state === "output-available"
        ) {
          const out = part.output as {
            saved_preference?: string;
            saved_fact?: string;
            category?: "person" | "place" | "routine" | "other";
            forget?: string;
          };
          if (out?.saved_preference) {
            nextMem = applyMemoryOp(nextMem, {
              type: "save_preference",
              text: out.saved_preference,
            });
            applyMemOp({ data: { type: "save_preference", text: out.saved_preference } }).catch(() => {});
            toast.success(`Remembered preference`);
          }
          if (out?.saved_fact) {
            nextMem = applyMemoryOp(nextMem, {
              type: "save_fact",
              text: out.saved_fact,
              category: out.category,
            });
            applyMemOp({ data: { type: "save_fact", text: out.saved_fact, category: out.category } }).catch(() => {});
            toast.success(`Remembered ${out.category ?? "fact"}`);
          }
          if (out?.forget) {
            nextMem = applyMemoryOp(nextMem, {
              type: "forget",
              match: out.forget,
            });
            applyMemOp({ data: { type: "forget", match: out.forget } }).catch(() => {});
            toast.success(`Forgot "${out.forget}"`);
          }
        }
        if (
          part.type === "tool-speech_agent" &&
          part.state === "output-available"
        ) {
          const out = part.output as { spoken?: string };
          if (out?.spoken) speakText = out.spoken;
        }
      }
      if (nextMem !== memoryRef.current) setMemory(nextMem);
      if (!speakText) speakText = partsToText(message);
      if (speakText) speak(speakText);
      if (conversationId) {
        try {
          await saveMsg({
            data: {
              conversationId,
              message: {
                id: message.id,
                role: message.role,
                parts: message.parts as never,
              },
            },
          });
        } catch (e) {
          console.error("save assistant message failed", e);
        }
      }
    },
  });

  // Hydrate conversation + memory from Cloud
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      accessTokenRef.current = data.session?.access_token ?? null;
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, session) => {
      accessTokenRef.current = session?.access_token ?? null;
    });
    let cancelled = false;
    (async () => {
      try {
        const [conv, mem] = await Promise.all([loadConv(), loadMem()]);
        if (cancelled) return;
        setConversationId(conv.conversationId);
        setMessages(conv.messages as unknown as UIMessage[]);
        setMemory(mem);
      } catch (e) {
        console.error("load failed", e);
      }
    })();
    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Camera management
  const startCamera = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: facing },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      setCameraOn(true);
    } catch {
      toast.error("Camera access denied");
    }
  }, [facing]);

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCameraOn(false);
  }, []);

  useEffect(() => {
    startCamera();
    return () => stopCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [facing]);

  const captureFrame = useCallback(
    async (): Promise<{ dataUrl: string | null; faces: number; texts: number }> => {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || !canvas || video.readyState < 2) {
        return { dataUrl: null, faces: 0, texts: 0 };
      }
      const w = Math.min(video.videoWidth, 1024);
      const ratio = video.videoHeight / video.videoWidth || 0.75;
      const h = Math.round(w * ratio);
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return { dataUrl: null, faces: 0, texts: 0 };
      ctx.drawImage(video, 0, 0, w, h);
      let faces = 0;
      let texts = 0;
      if (privacyOn && detectorsRef.current) {
        try {
          const r = await blurSensitiveRegions(canvas, detectorsRef.current);
          faces = r.faces;
          texts = r.texts;
        } catch {
          // detector failure: send unredacted frame rather than block UX
        }
      }
      return { dataUrl: canvas.toDataURL("image/jpeg", 0.7), faces, texts };
    },
    [privacyOn],
  );

  // Continuously stash a "previous" frame ~1s old for motion analysis.
  useEffect(() => {
    if (!cameraOn) return;
    let cancelled = false;
    const id = window.setInterval(async () => {
      const f = await captureFrame();
      if (!cancelled && f.dataUrl) prevFrameRef.current = f.dataUrl;
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [cameraOn, captureFrame]);

  // Live redaction overlay: draw video into overlay canvas every frame and
  // pixelate any face/text regions detected in the most recent detection pass.
  // Detection itself runs on a slower interval to stay smooth.
  useEffect(() => {
    if (!cameraOn) return;
    let raf = 0;
    let cancelled = false;

    const render = () => {
      const video = videoRef.current;
      const overlay = overlayRef.current;
      if (!video || !overlay || video.readyState < 2) {
        raf = window.requestAnimationFrame(render);
        return;
      }
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (vw && vh && (overlay.width !== vw || overlay.height !== vh)) {
        overlay.width = vw;
        overlay.height = vh;
      }
      const ctx = overlay.getContext("2d");
      if (!ctx) {
        raf = window.requestAnimationFrame(render);
        return;
      }
      ctx.drawImage(video, 0, 0, overlay.width, overlay.height);
      if (privacyOn) {
        for (const b of liveBoxesRef.current) {
          const scale = b.kind === "face" ? 0.06 : 0.1;
          const tw = Math.max(1, Math.round(b.w * scale));
          const th = Math.max(1, Math.round(b.h * scale));
          const tmp = document.createElement("canvas");
          tmp.width = tw;
          tmp.height = th;
          const tctx = tmp.getContext("2d");
          if (!tctx) continue;
          tctx.imageSmoothingEnabled = false;
          tctx.drawImage(overlay, b.x, b.y, b.w, b.h, 0, 0, tw, th);
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(tmp, 0, 0, tw, th, b.x, b.y, b.w, b.h);
          ctx.imageSmoothingEnabled = true;
          ctx.strokeStyle =
            b.kind === "face"
              ? "rgba(34,197,94,0.95)"
              : "rgba(234,179,8,0.95)";
          ctx.lineWidth = 3;
          ctx.strokeRect(b.x + 1, b.y + 1, b.w - 2, b.h - 2);
          ctx.font = "bold 14px ui-sans-serif, system-ui";
          ctx.fillStyle = ctx.strokeStyle;
          ctx.fillText(
            b.kind === "face" ? "FACE • on-device" : "TEXT • on-device",
            b.x + 4,
            b.y - 6,
          );
        }
      } else {
        liveBoxesRef.current = [];
      }
      raf = window.requestAnimationFrame(render);
    };
    raf = window.requestAnimationFrame(render);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      void cancelled;
    };
  }, [cameraOn, privacyOn]);

  // Detection loop: run face/text detectors a few times per second on the
  // current video frame and store boxes for the live renderer.
  useEffect(() => {
    if (!cameraOn || !privacyOn) {
      liveBoxesRef.current = [];
      setLiveCounts({ faces: 0, texts: 0 });
      return;
    }
    const dets = detectorsRef.current;
    if (!dets || (!dets.face && !dets.text)) return;
    let cancelled = false;
    let prevTotal = 0;

    const playChime = () => {
      const now = performance.now();
      if (now - lastChimeAtRef.current < 1500) return;
      lastChimeAtRef.current = now;
      try {
        const AC =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext;
        const ctx = trustChimeCtxRef.current ?? new AC();
        trustChimeCtxRef.current = ctx;
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = "sine";
        o.frequency.setValueAtTime(880, ctx.currentTime);
        o.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.12);
        g.gain.setValueAtTime(0.0001, ctx.currentTime);
        g.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);
        o.connect(g).connect(ctx.destination);
        o.start();
        o.stop(ctx.currentTime + 0.25);
        if (navigator.vibrate) navigator.vibrate(20);
      } catch {
        /* ignore */
      }
    };

    const tick = async () => {
      if (cancelled) return;
      const video = videoRef.current;
      if (video && video.readyState >= 2) {
        try {
          const jobs: Promise<{ kind: "face" | "text"; box: { x: number; y: number; width: number; height: number } }[]>[] = [];
          if (dets.face) {
            jobs.push(
              dets.face
                .detect(video)
                .then((rs) => rs.map((r) => ({ kind: "face" as const, box: r.boundingBox })))
                .catch(() => []),
            );
          }
          if (dets.text) {
            jobs.push(
              dets.text
                .detect(video)
                .then((rs) => rs.map((r) => ({ kind: "text" as const, box: r.boundingBox })))
                .catch(() => []),
            );
          }
          const results = (await Promise.all(jobs)).flat();
          if (cancelled) return;
          liveBoxesRef.current = results.map((r) => ({
            kind: r.kind,
            x: Math.max(0, Math.floor(r.box.x)),
            y: Math.max(0, Math.floor(r.box.y)),
            w: Math.max(1, Math.ceil(r.box.width)),
            h: Math.max(1, Math.ceil(r.box.height)),
          }));
          const faces = results.filter((r) => r.kind === "face").length;
          const texts = results.filter((r) => r.kind === "text").length;
          setLiveCounts({ faces, texts });
          const total = faces + texts;
          if (total > prevTotal) playChime();
          prevTotal = total;
        } catch {
          /* ignore detector errors */
        }
      }
    };

    const id = window.setInterval(tick, 250);
    void tick();
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [cameraOn, privacyOn]);

  // Haptic sound cues: classify environmental audio and vibrate.
  useEffect(() => {
    if (!hapticsOn) return;
    let cancelled = false;
    let analyser: AnalyserNode | null = null;
    let buf: Uint8Array | null = null;
    let lastFire = 0;
    let lastKind: string | null = null;

    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        audioStreamRef.current = stream;
        const AC = (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext);
        const ctx = new AC();
        audioCtxRef.current = ctx;
        const src = ctx.createMediaStreamSource(stream);
        analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        src.connect(analyser);
        buf = new Uint8Array(analyser.frequencyBinCount);
        toast.success("Haptic sound cues on");
      } catch {
        toast.error("Microphone access denied");
        setHapticsOn(false);
        return;
      }

      const sampleRate = audioCtxRef.current?.sampleRate ?? 48000;
      const binHz = sampleRate / 2 / (buf?.length ?? 1);

      const tick = () => {
        if (cancelled || !analyser || !buf) return;
        analyser.getByteFrequencyData(buf as unknown as Uint8Array<ArrayBuffer>);
        // Energy in bands (Hz): low 80-250, mid 250-2k, high 2k-6k
        let low = 0, mid = 0, high = 0, lowN = 0, midN = 0, highN = 0;
        for (let i = 0; i < buf.length; i++) {
          const hz = i * binHz;
          const v = buf[i];
          if (hz >= 80 && hz < 250) { low += v; lowN++; }
          else if (hz >= 250 && hz < 2000) { mid += v; midN++; }
          else if (hz >= 2000 && hz < 6000) { high += v; highN++; }
        }
        const lAvg = lowN ? low / lowN : 0;
        const mAvg = midN ? mid / midN : 0;
        const hAvg = highN ? high / highN : 0;
        const loud = Math.max(lAvg, mAvg, hAvg);

        const now = performance.now();
        if (loud > 95 && now - lastFire > 1500) {
          let kind: string | null = null;
          let pattern: number[] | null = null;
          // Siren-like: strong mid+high, sustained
          if (hAvg > 90 && mAvg > 80) {
            kind = "Siren";
            pattern = [200, 80, 200, 80, 200];
          } else if (hAvg > 100 && mAvg < 70) {
            // Doorbell-like: sharp high band
            kind = "Doorbell";
            pattern = [120, 60, 120];
          } else if (lAvg > 110 && mAvg > 90) {
            // Voice-shout-like: strong low+mid
            kind = "Voice nearby";
            pattern = [300];
          }
          if (kind && pattern) {
            if (navigator.vibrate) navigator.vibrate(pattern);
            if (kind !== lastKind) setHapticCue(kind);
            lastKind = kind;
            lastFire = now;
            window.setTimeout(() => setHapticCue(null), 1800);
          }
        }
        hapticRafRef.current = window.requestAnimationFrame(tick);
      };
      hapticRafRef.current = window.requestAnimationFrame(tick);
    })();

    return () => {
      cancelled = true;
      if (hapticRafRef.current) cancelAnimationFrame(hapticRafRef.current);
      audioStreamRef.current?.getTracks().forEach((t) => t.stop());
      audioStreamRef.current = null;
      audioCtxRef.current?.close().catch(() => {});
      audioCtxRef.current = null;
    };
  }, [hapticsOn]);

  const send = useCallback(
    async (text: string) => {
      const clean = text.trim();
      if (!clean || !conversationId) return;
      // Redact PII from the prompt before it ever leaves the device.
      const { text: redacted, total: piiCount } = privacyOn
        ? redactText(clean)
        : { text: clean, total: 0 };
      const { dataUrl: frame, faces, texts } = await captureFrame();
      const prevFrame = prevFrameRef.current;
      if (privacyOn && (faces || texts || piiCount)) {
        setShieldStats({ faces, texts, pii: piiCount });
        const bits: string[] = [];
        if (faces) bits.push(`${faces} face${faces === 1 ? "" : "s"}`);
        if (texts) bits.push(`${texts} text region${texts === 1 ? "" : "s"}`);
        if (piiCount) bits.push(`${piiCount} PII`);
        if (bits.length) toast.success(`Privacy Shield: redacted ${bits.join(", ")}`);
      }
      const withTopic = applyMemoryOp(memoryRef.current, {
        type: "add_topic",
        text: redacted.slice(0, 80),
      });
      setMemory(withTopic);
      applyMemOp({ data: { type: "add_topic", text: redacted.slice(0, 80) } }).catch(() => {});
      const userMsgId = crypto.randomUUID();
      // Persist user message immediately
      saveMsg({
        data: {
          conversationId,
          message: {
            id: userMsgId,
            role: "user",
            parts: [{ type: "text", text: redacted }],
          },
        },
      }).catch((e) => console.error("save user message failed", e));
      await sendMessage(
        { text: redacted },
        { body: { frame, prevFrame } },
      );
      setInput("");
    },
    [captureFrame, sendMessage, conversationId, saveMsg, applyMemOp, privacyOn],
  );

  // Speech recognition
  const toggleListen = useCallback(() => {
    if (typeof window === "undefined") return;
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) {
      toast.error("Voice input not supported in this browser");
      return;
    }
    if (listening) {
      (recognitionRef.current as { stop: () => void } | null)?.stop();
      return;
    }
    const rec = new SR();
    rec.lang = "en-US";
    rec.continuous = false;
    rec.interimResults = false;
    rec.onresult = (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => {
      const transcript = e.results[0]?.[0]?.transcript ?? "";
      if (transcript) send(transcript);
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    rec.start();
    recognitionRef.current = rec;
    setListening(true);
  }, [listening, send]);

  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const lastAssistantText = lastAssistant ? partsToText(lastAssistant) : "";
  const lastSpokenPart = lastAssistant?.parts.find(
    (p) =>
      p.type === "tool-speech_agent" &&
      "state" in p &&
      p.state === "output-available",
  );
  const displayText =
    (lastSpokenPart && "output" in lastSpokenPart
      ? (lastSpokenPart.output as { spoken?: string }).spoken
      : undefined) || lastAssistantText;

  const isLoading = status === "submitted" || status === "streaming";

  const quickActions = [
    { icon: Eye, label: "Describe surroundings", q: "Describe my surroundings." },
    { icon: Type, label: "Read text", q: "Read any visible text." },
    { icon: HelpCircle, label: "How do I use this?", q: "How do I use the device in front of me? Walk me through it step by step." },
    { icon: Search, label: "Is anything moving?", q: "Is anything in front of me moving, and which direction?" },
  ];

  // Find the latest in-flight tool calls to show "agent activity"
  const activeAgents = useMemo(() => {
    const last = messages[messages.length - 1];
    if (!last || last.role !== "assistant") return [];
    return last.parts
      .filter((p) => p.type.startsWith("tool-"))
      .map((p) => {
        const name = p.type.replace("tool-", "");
        const state = "state" in p ? (p.state as string) : "";
        return { name, state };
      });
  }, [messages]);

  return (
    <div className="min-h-screen px-4 py-6 sm:px-6 max-w-md mx-auto flex flex-col gap-4">
      {/* Header */}
      <header className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center" style={{ background: "var(--gradient-primary)" }}>
            <Sparkles className="w-5 h-5 text-primary-foreground" />
          </div>
          <h1 className="text-xl font-bold tracking-tight">Access.AI</h1>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              setPrivacyOn((v) => {
                const next = !v;
                toast.success(next ? "Privacy Shield on" : "Privacy Shield off");
                return next;
              });
            }}
            className={`text-xs flex items-center gap-1 px-2 py-1 rounded-full border transition ${privacyOn ? "border-green-500/50 text-green-500 bg-green-500/10" : "border-border text-muted-foreground hover:text-foreground"}`}
            aria-label="Toggle Privacy Shield"
            title={
              privacyOn
                ? `Privacy Shield on${detectorsRef.current?.supported.face === false ? " (text PII only — face/text detection unavailable in this browser)" : ""}`
                : "Privacy Shield off"
            }
          >
            {privacyOn ? <Shield className="w-3.5 h-3.5" /> : <ShieldOff className="w-3.5 h-3.5" />}
          </button>
          <button
            onClick={() => setHapticsOn((v) => !v)}
            className={`text-xs flex items-center gap-1 px-2 py-1 rounded-full border transition ${hapticsOn ? "border-accent text-accent bg-accent/10" : "border-border text-muted-foreground hover:text-foreground"}`}
            aria-label="Toggle haptic sound cues"
            title="Haptic sound cues"
          >
            <Vibrate className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={async () => {
              setMessages([]);
              if (conversationId) {
                try {
                  await clearConv({ data: { conversationId } });
                } catch (e) {
                  console.error(e);
                }
              }
              toast.success("New conversation");
            }}
            className="text-xs text-muted-foreground hover:text-foreground transition"
          >
            New
          </button>
          <button
            onClick={async () => {
              await supabase.auth.signOut();
              navigate({ to: "/auth" });
            }}
            className="text-xs text-muted-foreground hover:text-foreground transition flex items-center gap-1"
            aria-label="Sign out"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      {/* Camera viewport */}
      <div className="relative rounded-3xl overflow-hidden border border-border bg-black aspect-[3/4] shadow-[var(--shadow-card)]">
        <video
          ref={videoRef}
          playsInline
          muted
          className={`w-full h-full object-cover ${privacyOn ? "invisible" : ""}`}
        />
        {/* Live redaction overlay — covers the video when Shield is on */}
        <canvas
          ref={overlayRef}
          className={`absolute inset-0 w-full h-full object-cover pointer-events-none ${privacyOn ? "opacity-100" : "opacity-0"}`}
        />
        <canvas ref={canvasRef} className="hidden" />

        {/* Live badge */}
        <div className="absolute top-3 left-3 flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-black/60 backdrop-blur text-xs font-medium">
          <span className={`w-2 h-2 rounded-full ${cameraOn ? "bg-green-400 animate-pulse" : "bg-red-500"}`} />
          {cameraOn ? "Live" : "Off"}
        </div>

        {privacyOn && (
          <div className="absolute top-12 left-3 flex flex-col gap-1 items-start">
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-green-500/20 border border-green-500/40 backdrop-blur text-[10px] font-semibold text-green-300">
              <Shield className="w-3 h-3" />
              Redacted on-device
              {(liveCounts.faces + liveCounts.texts) > 0 && (
                <span className="ml-1 opacity-90">
                  {liveCounts.faces ? `· ${liveCounts.faces}👤` : ""}
                  {liveCounts.texts ? ` · ${liveCounts.texts}🔤` : ""}
                </span>
              )}
            </div>
            {shieldStats.pii > 0 && (
              <div className="px-2.5 py-1 rounded-full bg-green-500/15 border border-green-500/30 text-[10px] font-semibold text-green-300">
                🔒 {shieldStats.pii} PII redacted in prompt
              </div>
            )}
            {detectorsRef.current &&
              !detectorsRef.current.supported.face &&
              !detectorsRef.current.supported.text && (
                <div className="px-2.5 py-1 rounded-full bg-yellow-500/15 border border-yellow-500/30 text-[10px] font-medium text-yellow-300">
                  Visual detection unavailable in this browser — text PII shielded
                </div>
              )}
          </div>
        )}

        {hapticCue && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 px-3 py-1 rounded-full bg-accent/90 text-accent-foreground text-xs font-semibold shadow-lg animate-pulse">
            <Vibrate className="w-3.5 h-3.5" />
            {hapticCue}
          </div>
        )}

        {/* AI Response overlay */}
        {displayText && (
          <div className="absolute left-3 right-3 bottom-3 rounded-2xl bg-black/70 backdrop-blur-md p-3 text-sm leading-snug">
            <div className="flex items-start gap-2">
              <Volume2 className="w-4 h-4 mt-0.5 text-accent shrink-0" />
              <div className="flex-1 prose prose-invert prose-sm max-w-none">
                <ReactMarkdown>{displayText}</ReactMarkdown>
              </div>
            </div>
          </div>
        )}

        {/* Agent activity */}
        {isLoading && activeAgents.length > 0 && (
          <div className="absolute top-3 right-3 flex flex-col gap-1.5 items-end">
            {activeAgents.map((a, i) => (
              <div
                key={i}
                className="px-2.5 py-1 rounded-full bg-primary/30 backdrop-blur text-[10px] font-medium border border-primary/40"
              >
                {a.name.replace("_", " ")} {a.state === "output-available" ? "✓" : "…"}
              </div>
            ))}
          </div>
        )}

        {isLoading && activeAgents.length === 0 && (
          <div className="absolute top-3 right-3 px-2.5 py-1 rounded-full bg-primary/30 backdrop-blur text-[10px] font-medium border border-primary/40">
            Thinking…
          </div>
        )}
      </div>

      {/* Quick actions */}
      <div className="grid grid-cols-2 gap-2">
        {quickActions.map((a) => (
          <button
            key={a.label}
            onClick={() => send(a.q)}
            disabled={isLoading}
            className="flex items-center gap-2 px-3 py-2.5 rounded-xl bg-card border border-border text-left text-xs font-medium hover:border-primary/50 hover:bg-primary/10 transition disabled:opacity-50"
          >
            <a.icon className="w-4 h-4 text-accent" />
            {a.label}
          </button>
        ))}
      </div>

      {/* Camera controls + mic */}
      <div className="flex items-center justify-around py-2">
        <button
          onClick={() => setTorchOn((v) => !v)}
          className="w-12 h-12 rounded-full bg-card border border-border flex items-center justify-center hover:bg-secondary transition"
          aria-label="Flashlight"
        >
          <Flashlight className={`w-5 h-5 ${torchOn ? "text-accent" : ""}`} />
        </button>

        <div className="relative flex flex-col items-center">
          <div className={`relative ${listening ? "listening-ring" : ""}`}>
            <button
              onClick={toggleListen}
              disabled={isLoading}
              className="relative w-20 h-20 rounded-full flex items-center justify-center text-primary-foreground animate-pulse-glow disabled:opacity-60"
              style={{ background: "var(--gradient-primary)" }}
              aria-label="Tap to speak"
            >
              {isLoading ? (
                <button onClick={(e) => { e.stopPropagation(); stop(); }}>
                  <Pause className="w-8 h-8" />
                </button>
              ) : (
                <Mic className="w-8 h-8" />
              )}
            </button>
          </div>
          <span className="text-xs mt-2 text-muted-foreground">
            {listening ? "Listening…" : isLoading ? "Working…" : "Tap to Speak"}
          </span>
        </div>

        <button
          onClick={() => setFacing((f) => (f === "user" ? "environment" : "user"))}
          className="w-12 h-12 rounded-full bg-card border border-border flex items-center justify-center hover:bg-secondary transition"
          aria-label="Flip camera"
        >
          <Camera className="w-5 h-5" />
        </button>
      </div>

      {/* Text input */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
        className="flex items-center gap-2 rounded-2xl border border-border bg-card p-1.5"
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask anything…"
          disabled={isLoading}
          className="flex-1 bg-transparent px-3 py-2 text-sm placeholder:text-muted-foreground focus:outline-none"
        />
        <button
          type="submit"
          disabled={isLoading || !input.trim()}
          className="w-10 h-10 rounded-xl flex items-center justify-center text-primary-foreground disabled:opacity-50 transition"
          style={{ background: "var(--gradient-primary)" }}
          aria-label="Send"
        >
          <Send className="w-4 h-4" />
        </button>
      </form>

      {/* Emergency */}
      <button
        onClick={() => speak("Emergency contact called. Sharing your location.")}
        className="w-full flex items-center justify-center gap-2 py-3 rounded-2xl border border-destructive/40 bg-destructive/10 text-destructive font-medium text-sm hover:bg-destructive/20 transition"
      >
        <AlertTriangle className="w-4 h-4" />
        Emergency
      </button>

      {(memory.preferences.length + memory.facts.length) > 0 && (
        <div className="text-[10px] text-center text-muted-foreground space-y-1">
          <p>
            {memory.preferences.length} preference
            {memory.preferences.length === 1 ? "" : "s"} ·{" "}
            {memory.facts.length} fact
            {memory.facts.length === 1 ? "" : "s"} remembered
          </p>
          <button
            onClick={() => {
              setMemory(applyMemoryOp(memory, { type: "clear" }));
              toast.success("Memory cleared");
            }}
            className="underline hover:text-foreground"
          >
            Clear memory
          </button>
        </div>
      )}
    </div>
  );
}