import ysFixWebmDuration from "fix-webm-duration";

const CAPTURE_KEYWORDS = /capture|hdmi|elgato|avermedia|cam\s?link|macrosilicon/i;

const TEST_RESOLUTIONS: [number, number][] = [
  [3840, 2160], [2560, 1440], [1920, 1080], [1280, 720],
  [640, 480], [640, 360],
];

const TEST_FRAMERATES = [144, 120, 60, 30, 25];

interface Settings {
  videoDeviceId: string;
  audioDeviceId: string;
  resolution: string;
  framerate: number;
}

class StreamCap {
  private el = {
    video: document.querySelector("#video") as HTMLVideoElement,
    fullscreen: document.querySelector("#fullscreen") as HTMLButtonElement,
    unmute: document.querySelector("#unmute") as HTMLButtonElement,
    videoSel: document.querySelector("#videoDeviceSelect") as HTMLSelectElement,
    resolution: document.querySelector("#resolutionSelect") as HTMLSelectElement,
    framerate: document.querySelector("#framerateSelect") as HTMLSelectElement,
    audio: document.querySelector("#audioDeviceSelect") as HTMLSelectElement,
    snapshot: document.querySelector("#snapshot") as HTMLButtonElement,
    record: document.querySelector("#record") as HTMLButtonElement,
    recordLabel: document.querySelector("#record span") as HTMLSpanElement,
    reset: document.querySelector("#reset") as HTMLButtonElement,
    settings: document.querySelector("#capture-settings") as HTMLFieldSetElement,
    placeholder: document.querySelector("#preview-placeholder") as HTMLParagraphElement,
    status: document.querySelector("#status-message") as HTMLParagraphElement,
  };

  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private blobs: Blob[] = [];
  private recStart = 0;
  private statusTimer: number | undefined;

  private videoId = "";
  private audioId = "";
  private resolution = "1920x1080";
  private framerate = 30;
  private recording = false;
  private busy = false;

  // resolution → set of supported fps
  private modes = new Map<string, Set<number>>();

  constructor() {
    this.listen();
    this.init();
  }

  // ── Init ────────────────────────────────────────────────────

  private async init() {
    await this.connect(async () => {
      if (!navigator.mediaDevices?.getUserMedia)
        throw new Error("Camera access requires HTTPS or localhost and a supported browser");

      this.loadSettings();

      if (!this.videoId || !this.audioId || !(await this.deviceExists(this.videoId))) {
        this.status("Allow camera and microphone access when prompted", "loading");
        await this.pickDevices();
      }

      this.status("Checking capture settings…", "loading");
      await this.probe();
      await this.startStream();
    });
  }

  // ── Device selection ────────────────────────────────────────

  private async pickDevices() {
    const tmp = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });

    // Respect whatever the user chose in the browser permission prompt
    const chosenVideo = tmp.getVideoTracks()[0]?.getSettings().deviceId;
    const chosenAudio = tmp.getAudioTracks()[0]?.getSettings().deviceId;
    tmp.getTracks().forEach((t) => t.stop());

    const all = await navigator.mediaDevices.enumerateDevices();
    const vids = all.filter((d) => d.kind === "videoinput");
    const auds = all.filter((d) => d.kind === "audioinput");

    if (!vids.length) throw new Error("No video devices found");

    // User's browser-level choice first, then capture card keyword, then first available
    this.videoId = chosenVideo
      || vids.find((d) => CAPTURE_KEYWORDS.test(d.label))?.deviceId
      || vids[0].deviceId;

    this.audioId = chosenAudio
      || auds.find((d) => d.deviceId !== "default" && d.deviceId !== "communications")?.deviceId
      || auds[0]?.deviceId || "";

    this.save();
  }

  // ── Capability probing ──────────────────────────────────────
  // Opens a test stream at each resolution to discover actual framerates.

  private async probe() {
    this.modes.clear();

    for (const [w, h] of TEST_RESOLUTIONS) {
      let s: MediaStream | null = null;
      try {
        s = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: this.videoId }, width: { exact: w }, height: { exact: h } },
          audio: false,
        });
        const track = s.getVideoTracks()[0];
        const fps = new Set<number>();

        if (track.getCapabilities) {
          const cap = track.getCapabilities();
          if (cap.frameRate) {
            for (const f of TEST_FRAMERATES) {
              if (cap.frameRate.min! <= f && cap.frameRate.max! >= f) fps.add(f);
            }
          }
        }

        const actual = track.getSettings();
        if (actual.frameRate) fps.add(Math.round(actual.frameRate));
        if (fps.size === 0) fps.add(30);

        this.modes.set(`${w}x${h}`, fps);
      } catch { /* resolution not supported */ }
      finally { s?.getTracks().forEach((t) => t.stop()); }
    }

    if (this.modes.size === 0) this.modes.set("640x480", new Set([30]));
  }

  // ── Stream lifecycle ────────────────────────────────────────

  private async connect(start: () => Promise<void>) {
    if (this.busy || this.recording) return;
    this.busy = true;
    this.updateControls();

    try {
      await start();
      this.status("Live preview", "success");
    } catch (error) {
      this.stop();
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        this.status("Allow camera and microphone access, then reload", "error");
      } else {
        this.status(error instanceof Error ? error.message : "Could not start the preview", "error");
      }
    } finally {
      this.busy = false;
      this.updateControls();
    }
  }

  private async startStream() {
    this.status("Starting preview…", "loading");
    const [w, h] = this.resolution.split("x").map(Number);
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: { exact: this.videoId },
        width: { ideal: w }, height: { ideal: h },
        frameRate: { ideal: this.framerate },
      },
      audio: {
        deviceId: { exact: this.audioId },
        echoCancellation: false, autoGainControl: false, noiseSuppression: false,
      },
    });

    this.stream = stream;
    const video = this.el.video;
    video.muted = false;
    video.srcObject = stream;
    try {
      await video.play();
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "NotAllowedError") throw error;
      video.muted = true;
      await video.play();
    }

    const settings = stream.getVideoTracks()[0].getSettings();
    this.resolution = `${settings.width}x${settings.height}`;
    this.framerate = settings.frameRate ? Math.round(settings.frameRate) : this.framerate;

    this.setupRecorder();
    await this.updateUI();
    this.save();
  }

  private stop() {
    if (!this.stream) return;
    this.el.video.srcObject = null;
    this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.recorder = null;
    this.updateControls();
  }

  // ── Recording ───────────────────────────────────────────────

  private setupRecorder() {
    if (!this.stream) return;
    try {
      const mime = [
        "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus",
        "video/webm", "video/mp4",
      ].find((t) => MediaRecorder.isTypeSupported(t)) || "";

      const opts: MediaRecorderOptions = { videoBitsPerSecond: 8_000_000 };
      if (mime) opts.mimeType = mime;

      const recorder = new MediaRecorder(this.stream, opts);
      this.recorder = recorder;
      recorder.ondataavailable = ({ data }) => { if (data.size) this.blobs.push(data); };
      recorder.onstop = () => { void this.finishRecording(recorder.mimeType); };
      recorder.onerror = () => {
        this.status("Recording error", "error");
      };
    } catch (e) {
      console.warn("MediaRecorder setup failed:", e);
      this.recorder = null;
    }
  }

  private toggleRecord() {
    const recorder = this.recorder;
    if (!recorder || this.el.record.disabled) return;

    try {
      if (this.recording) {
        recorder.stop();
        this.status("Saving recording…", "loading");
      } else {
        this.recStart = performance.now();
        recorder.start(500);
        this.recording = true;
        this.status("Recording", "success");
      }
    } catch {
      this.status("Could not change recording state", "error");
    }
    this.updateControls();
  }

  private async finishRecording(mime: string) {
    this.updateControls();
    const type = mime || this.blobs[0]?.type || "video/webm";
    const webm = type.startsWith("video/webm");
    const blob = new Blob(this.blobs, { type });
    this.blobs = [];

    try {
      if (!blob.size) {
        this.status("No video was recorded", "error");
        return;
      }
      const file = webm
        ? await ysFixWebmDuration(blob, performance.now() - this.recStart, { logger: false }).catch(() => blob)
        : blob;
      this.download(URL.createObjectURL(file), `recording_${Date.now()}.${webm ? "webm" : "mp4"}`);
      this.status("Recording saved", "success", 2000);
    } finally {
      this.recording = false;
      this.updateControls();
      if (this.stream?.getVideoTracks()[0]?.readyState === "ended") void this.deviceChanged();
    }
  }

  // ── UI ──────────────────────────────────────────────────────

  private updateControls() {
    const ready = this.stream !== null && !this.busy;
    const active = this.recorder?.state === "recording";
    this.el.video.hidden = !ready;
    this.el.placeholder.hidden = ready;
    this.el.settings.disabled = this.busy || this.recording || !this.el.videoSel.value;
    this.el.fullscreen.disabled = !ready;
    this.el.unmute.hidden = !ready || !this.el.video.muted;
    this.el.snapshot.disabled = !ready;
    this.el.record.disabled = !ready || !this.recorder || (this.recording && !active);
    this.el.record.toggleAttribute("data-recording", active);
    this.el.recordLabel.textContent = active ? "Stop recording" : this.recording ? "Saving…" : "Record";
    this.el.reset.disabled = this.recording;
  }

  private async updateUI() {
    const resolutions = new Set(TEST_RESOLUTIONS.map(([w, h]) => `${w}x${h}`));
    resolutions.add(this.resolution);
    const allRes = Array.from(resolutions, (value) => ({
      value,
      label: value.replace("x", " × "),
      selected: value === this.resolution,
      disabled: value !== this.resolution && !this.modes.has(value),
    }));
    this.fill(this.el.resolution, allRes);

    const fps = this.modes.get(this.resolution);
    const knownFps = new Set(TEST_FRAMERATES);
    fps?.forEach((f) => knownFps.add(f));
    knownFps.add(this.framerate);
    const allFps = Array.from(knownFps).sort((a, b) => b - a).map((f) => ({
      value: String(f), label: `${f} fps`, selected: f === this.framerate,
      disabled: f !== this.framerate && !fps?.has(f),
    }));
    this.fill(this.el.framerate, allFps);

    await navigator.mediaDevices.enumerateDevices().then((devs) => {
      const vids = devs.filter((d) => d.kind === "videoinput");
      this.fill(
        this.el.videoSel,
        vids.map((d) => ({ value: d.deviceId, label: this.deviceLabel(d), selected: d.deviceId === this.videoId })),
      );

      const auds = devs.filter((d) => d.kind === "audioinput");
      const cur = this.stream?.getAudioTracks()[0]?.getSettings().deviceId || this.audioId;
      this.fill(
        this.el.audio,
        auds.map((d) => ({ value: d.deviceId, label: this.deviceLabel(d), selected: d.deviceId === cur })),
      );
    }).catch(() => {});
  }

  private fill(
    sel: HTMLSelectElement,
    opts: { value: string; label: string; selected: boolean; disabled?: boolean }[],
  ) {
    sel.replaceChildren(...opts.map(({ label, value, selected, disabled }) => {
      const option = new Option(label, value, false, selected);
      option.disabled = disabled ?? false;
      return option;
    }));
  }

  // ── Screenshot ──────────────────────────────────────────────

  private screenshot() {
    const v = this.el.video;
    if (!v.videoWidth) { this.status("No video", "error"); return; }
    const c = document.createElement("canvas");
    c.width = v.videoWidth; c.height = v.videoHeight;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(v, 0, 0);
    this.download(c.toDataURL("image/png"), `screenshot_${Date.now()}.png`);
    this.status("Screenshot saved", "success", 2000);
  }

  // ── Helpers ─────────────────────────────────────────────────

  private async deviceExists(deviceId: string): Promise<boolean> {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      return devs.some((d) => d.kind === "videoinput" && d.deviceId === deviceId);
    } catch { return false; }
  }

  private bestFps(res: string): number {
    const fps = this.modes.get(res);
    return fps?.size ? Math.max(...fps) : 30;
  }

  private deviceLabel(d: MediaDeviceInfo): string {
    return d.label || d.deviceId.slice(0, 8);
  }

  private download(url: string, name: string) {
    const a = document.createElement("a");
    a.href = url; a.download = name; a.click();
    if (url.startsWith("blob:")) window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private status(msg: string, type: "loading" | "error" | "success", ms = 0) {
    const el = this.el.status;
    window.clearTimeout(this.statusTimer);
    el.textContent = msg;
    el.dataset.state = type;
    if (ms > 0) {
      this.statusTimer = window.setTimeout(() => {
        this.status(this.recording ? "Recording" : "Live preview", "success");
      }, ms);
    }
  }

  private save() { localStorage.setItem("settings", JSON.stringify(this.getSettings())); }

  private getSettings(): Settings {
    return { videoDeviceId: this.videoId, audioDeviceId: this.audioId, resolution: this.resolution, framerate: this.framerate };
  }

  private loadSettings() {
    try {
      const s: Settings = JSON.parse(localStorage.getItem("settings") || "");
      this.videoId = s.videoDeviceId || "";
      this.audioId = s.audioDeviceId || "";
      this.resolution = s.resolution || "1920x1080";
      this.framerate = s.framerate || 30;
    } catch { /* no stored settings */ }
  }

  private async fullscreen() {
    const video = this.el.video as HTMLVideoElement & {
      webkitEnterFullscreen?: () => void;
      webkitRequestFullscreen?: () => void;
    };
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.fullscreenEnabled) await video.requestFullscreen();
      else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      else if (video.webkitRequestFullscreen) video.webkitRequestFullscreen();
      else this.status("Fullscreen is unavailable", "error");
    } catch {
      this.status("Fullscreen is unavailable", "error");
    }
  }

  private async deviceChanged() {
    if (this.busy || this.recording) return;
    if (await this.deviceExists(this.videoId)) {
      if (!this.busy) await this.updateUI();
      return;
    }

    await this.connect(async () => {
      this.status("Looking for a capture device…", "loading");
      this.stop();
      await this.pickDevices();
      await this.probe();
      await this.startStream();
    });
  }

  // ── Events ──────────────────────────────────────────────────

  private listen() {
    this.el.resolution.addEventListener("change", () => {
      void this.connect(async () => {
        this.resolution = this.el.resolution.value;
        if (!this.modes.get(this.resolution)?.has(this.framerate)) {
          this.framerate = this.bestFps(this.resolution);
        }
        this.stop();
        await this.startStream();
      });
    });

    this.el.framerate.addEventListener("change", () => {
      void this.connect(async () => {
        this.framerate = Number(this.el.framerate.value);
        this.stop();
        await this.startStream();
      });
    });

    this.el.videoSel.addEventListener("change", () => {
      void this.connect(async () => {
        this.videoId = this.el.videoSel.value;
        this.status("Checking capture settings…", "loading");
        this.stop();
        await this.probe();
        this.resolution = this.modes.keys().next().value ?? "1920x1080";
        this.framerate = this.bestFps(this.resolution);
        await this.startStream();
      });
    });

    this.el.audio.addEventListener("change", () => {
      void this.connect(async () => {
        this.audioId = this.el.audio.value;
        this.stop();
        await this.startStream();
      });
    });

    this.el.fullscreen.addEventListener("click", () => { void this.fullscreen(); });
    this.el.video.addEventListener("dblclick", () => { void this.fullscreen(); });

    this.el.unmute.addEventListener("click", () => {
      this.el.video.muted = false;
      this.updateControls();
    });
    this.el.snapshot.addEventListener("click", () => this.screenshot());
    this.el.record.addEventListener("click", () => this.toggleRecord());

    this.el.reset.addEventListener("click", () => {
      if (confirm("Reset capture settings?")) {
        localStorage.removeItem("settings");
        location.reload();
      }
    });

    navigator.mediaDevices?.addEventListener("devicechange", () => {
      void this.deviceChanged();
    });
  }
}

new StreamCap();
