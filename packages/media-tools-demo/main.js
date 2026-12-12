// @ts-check
import { monotonicFactory } from "ulid";
import {
  MediaTypes,
  fix as mediaToolsChunkFix,
  mp4,
  ogg,
  utils,
  webm,
} from "@ludovicm67/media-tools";

/**
 * @typedef {import("@ludovicm67/media-tools").Buffer} Buffer
 * @typedef {import("@ludovicm67/media-tools").MediaTypeValue} MediaTypeValue
 *
 * @typedef {object} Format
 * @property {string} id Identifier, as used in the `format` query parameter.
 * @property {string} label Human-readable name.
 * @property {MediaTypeValue} mediaType Media type to pass to `fix()`.
 * @property {string} extension File extension.
 * @property {string[]} mimeTypes MIME types to try, by order of preference.
 *
 * @typedef {object} RecordingSession
 * @property {Format} format
 * @property {string} mimeType MIME type of the recorded chunks.
 * @property {string} apiCall Backend endpoint for the fixed chunks.
 * @property {MediaStream} stream
 * @property {MediaRecorder} recorder
 * @property {AudioContext | null} audioContext
 * @property {ReturnType<typeof setInterval> | null} requestDataInterval
 * @property {number | null} animationFrame
 * @property {Blob[]} pendingChunks Chunks received but not processed yet.
 * @property {Buffer | null} previousChunk Last (fixed) chunk.
 * @property {Promise<void>} sendQueue Serializes the processing of the chunks.
 * @property {Promise<void>} stopped Resolves on the recorder `stop` event.
 * @property {boolean} hasMedia Whether a chunk with audio data was received.
 * @property {number} chunksSent Number of uploaded (fixed) chunks.
 * @property {number} rawChunksSent Number of uploaded raw (debug) chunks.
 */

// Options, from the query string:
//  - `format`: webm, ogg or mp4 (default: the first one supported by the browser)
//  - `interval`: duration of each chunk, in milliseconds (default: 5000)
//  - `chunking`: how chunks are produced: `timeslice` (default), using
//    `MediaRecorder.start(interval)`, or `requestData`, calling
//    `MediaRecorder.requestData()` every `interval` milliseconds. Note that
//    Chromium's MP4 recorder only emits audio data in `timeslice` mode.
//  - `debug=1`: log debug information from the media-tools library
const params = new URLSearchParams(window.location.search);
const debug = params.get("debug") === "1";
const chunkInterval = Math.min(Math.max(Number(params.get("interval")) || 5000, 250), 60_000);
const chunkingMode = params.get("chunking") === "requestData" ? "requestData" : "timeslice";

// Configurable variables
const audioDetectionLevel = 0.005;
const audioDetectionCounter = 5;
const audioMinDetectionCounter = 2;

/**
 * Check whether a chunk contains audio data, and not only headers.
 *
 * @param {MediaTypeValue} mediaType
 * @param {Buffer} chunk
 * @returns {boolean}
 */
const containsAudio = (mediaType, chunk) => {
  switch (mediaType) {
    case MediaTypes.MP4:
      return mp4.parse(chunk).chunks.some((box) => box.type === "mdat");
    case MediaTypes.OGG:
      return ogg.parse(chunk).pages.some((page) => !page.isMetadata);
    case MediaTypes.WEBM:
      return webm
        .decode(chunk)
        .decoded.some(([, element]) => element.name === "SimpleBlock" || element.name === "Block");
    default:
      return true;
  }
};

/** @type {Format[]} */
const formats = [
  {
    id: "webm",
    label: "WebM",
    mediaType: MediaTypes.WEBM,
    extension: "webm",
    mimeTypes: ["audio/webm;codecs=opus", "audio/webm"],
  },
  {
    id: "ogg",
    label: "Ogg",
    mediaType: MediaTypes.OGG,
    extension: "ogg",
    mimeTypes: ["audio/ogg;codecs=opus", "audio/ogg"],
  },
  {
    id: "mp4",
    label: "MP4",
    mediaType: MediaTypes.MP4,
    extension: "mp4",
    mimeTypes: ["audio/mp4"],
  },
];

const hasMediaRecorder = typeof MediaRecorder !== "undefined";

/**
 * Get the first MIME type of the format that the browser can record.
 *
 * @param {Format} format
 * @returns {string | undefined}
 */
const getSupportedMimeType = (format) =>
  hasMediaRecorder
    ? format.mimeTypes.find((type) => MediaRecorder.isTypeSupported(type))
    : undefined;

const ulid = monotonicFactory();
const userId = ulid();
console.log(`Current user ID=${userId}`);

// HTML elements from the page
const root = document.documentElement;
const audioSourceSelect = /** @type {HTMLSelectElement} */ (document.getElementById("audioSource"));
const getSourceBtn = /** @type {HTMLButtonElement} */ (document.getElementById("getSources"));
const formatSelect = /** @type {HTMLSelectElement} */ (document.getElementById("format"));
const formatInfo = /** @type {HTMLElement} */ (document.getElementById("formatInfo"));
const startBtn = /** @type {HTMLButtonElement} */ (document.getElementById("startBtn"));
const stopBtn = /** @type {HTMLButtonElement} */ (document.getElementById("stopBtn"));
const statusElement = /** @type {HTMLElement} */ (document.getElementById("status"));
const transcriptionsElement = /** @type {HTMLElement} */ (
  document.getElementById("transcriptions")
);
const audioLevelElement = /** @type {HTMLProgressElement} */ (
  document.getElementById("audioLevel")
);
const enableTranscriptionsElement = /** @type {HTMLInputElement} */ (
  document.getElementById("enableTranscriptions")
);

// Internal state
let audioLevel = 0.0;
let microphoneReady = false;
/** @type {RecordingSession | null} */
let session = null;
let errorCount = 0;

// Some state is exposed as `data-*` attributes on the root element, for the e2e tests.
root.dataset.userId = userId;
root.dataset.recordingState = "idle";
root.dataset.chunksSent = "0";
root.dataset.rawChunksSent = "0";
root.dataset.errors = "0";

/**
 * Report an error to the user.
 *
 * @param {string} message
 * @param {unknown} [error]
 */
const reportError = (message, error) => {
  const details = error instanceof Error ? error.message : error ? String(error) : "";
  const fullMessage = details ? `${message}: ${details}` : message;
  console.error(fullMessage, error ?? "");
  errorCount += 1;
  root.dataset.errors = String(errorCount);
  const line = document.createElement("div");
  line.textContent = fullMessage;
  statusElement.appendChild(line);
};

/**
 * Update the recording state.
 *
 * @param {"idle" | "starting" | "recording" | "stopping" | "stopped"} state
 */
const setRecordingState = (state) => {
  root.dataset.recordingState = state;
};

/**
 * Stop all tracks of a media stream (releases the microphone).
 *
 * @param {MediaStream} stream
 */
const stopStream = (stream) => {
  stream.getTracks().forEach((track) => track.stop());
};

// --- Format selection --------------------------------------------------------

/** @returns {Format} */
const getSelectedFormat = () => formats.find((f) => f.id === formatSelect.value) || formats[0];

const updateFormatInfo = () => {
  const format = getSelectedFormat();
  const mimeType = getSupportedMimeType(format);
  root.dataset.format = format.id;
  root.dataset.mimeType = mimeType || "";
  formatInfo.textContent = mimeType
    ? `Recording format: ${format.label} (${mimeType})`
    : `${format.label} recording is not supported by this browser`;
  startBtn.disabled = !mimeType || !microphoneReady;
};

const initFormats = () => {
  for (const format of formats) {
    const option = document.createElement("option");
    option.value = format.id;
    const supported = Boolean(getSupportedMimeType(format));
    option.textContent = supported ? format.label : `${format.label} (not supported)`;
    option.disabled = !supported;
    formatSelect.appendChild(option);
  }

  const defaultFormat = formats.find((format) => getSupportedMimeType(format));
  const requestedId = params.get("format");
  const requestedFormat = formats.find((format) => format.id === requestedId);
  if (requestedId && !requestedFormat) {
    reportError(`Unknown format '${requestedId}'`);
  } else if (requestedFormat && !getSupportedMimeType(requestedFormat)) {
    reportError(`The '${requestedFormat.id}' format is not supported by this browser`);
  }

  if (!hasMediaRecorder) {
    reportError("MediaRecorder is not supported by this browser");
  }

  const selected =
    (requestedFormat && getSupportedMimeType(requestedFormat) && requestedFormat) ||
    defaultFormat ||
    formats[0];
  formatSelect.value = selected.id;
  updateFormatInfo();

  formatSelect.addEventListener("change", () => {
    updateFormatInfo();
    // Keep the selected format on page refresh
    const url = new URL(window.location.href);
    url.searchParams.set("format", formatSelect.value);
    window.history.replaceState(null, "", url);
  });
};

// --- Audio sources -----------------------------------------------------------

const initSources = async () => {
  console.log("initSources");
  // Request the permission first, so that the device labels are available
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  stopStream(stream);

  const mediaDevices = await navigator.mediaDevices.enumerateDevices();
  const audioSources = mediaDevices.filter((device) => device.kind === "audioinput");
  console.log("audioSources:", audioSources);

  const previousValue = audioSourceSelect.value;
  audioSourceSelect.replaceChildren(
    ...audioSources.map((mic) => {
      const option = document.createElement("option");
      option.value = mic.deviceId;
      option.textContent = mic.label || `Microphone (${mic.deviceId.substring(0, 8)}...)`;
      return option;
    }),
  );
  if (audioSources.some((mic) => mic.deviceId === previousValue)) {
    audioSourceSelect.value = previousValue;
  }
  audioSourceSelect.disabled = audioSources.length === 0 || session !== null;
  microphoneReady = true;
  updateFormatInfo();
};

const refreshSources = async () => {
  try {
    await initSources();
  } catch (error) {
    microphoneReady = false;
    updateFormatInfo();
    reportError("Unable to access the microphone", error);
  }
};

// --- Recording ---------------------------------------------------------------

/**
 * Upload an audio blob to the backend.
 *
 * @param {string} endpoint Backend endpoint: `audio`, `transcribe` or `debug`.
 * @param {Blob} blob The audio data.
 * @param {string} extension The file extension.
 * @returns {Promise<string>} The response body.
 */
const upload = async (endpoint, blob, extension) => {
  const body = new FormData();
  body.append("audio", blob, `audio.${extension}`);
  const response = await fetch(`/backend/${endpoint}/${userId}`, {
    method: "POST",
    body,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`'${endpoint}' upload failed with HTTP ${response.status}: ${text}`);
  }
  return text;
};

/**
 * Process the pending chunks of the session: fix them using the previous
 * chunk, and upload both the fixed and the raw (debug) versions.
 * Calls are serialized through `session.sendQueue`.
 *
 * @param {RecordingSession} s
 */
const sendPendingChunks = async (s) => {
  // Take the chunks synchronously, so that chunks arriving in the meantime
  // are handled by the next call.
  const chunks = s.pendingChunks.splice(0);
  if (chunks.length < 1) {
    return;
  }

  const rawBlob = new Blob(chunks, { type: s.mimeType });
  const rawBuffer = await utils.blobToArrayBuffer(rawBlob);

  const fixedChunk = s.previousChunk
    ? mediaToolsChunkFix(s.previousChunk, rawBuffer, {
        mediaType: s.format.mediaType,
        debug,
      })
    : rawBuffer;
  s.previousChunk = fixedChunk;

  // Some browsers (e.g. Chromium for MP4) first emit a chunk with only the
  // headers: it is not uploaded (nothing to play), but is still used to fix
  // the next chunk.
  if (!s.hasMedia) {
    s.hasMedia = containsAudio(s.format.mediaType, fixedChunk);
  }

  const fixedBlob = new Blob([/** @type {BlobPart} */ (fixedChunk)], { type: s.mimeType });
  const [response] = await Promise.all([
    s.hasMedia ? upload(s.apiCall, fixedBlob, s.format.extension) : null,
    upload("debug", rawBlob, s.format.extension),
  ]);

  s.rawChunksSent += 1;
  root.dataset.rawChunksSent = String(s.rawChunksSent);
  if (!s.hasMedia) {
    return;
  }
  s.chunksSent += 1;
  root.dataset.chunksSent = String(s.chunksSent);
  if (s.apiCall === "transcribe") {
    const item = document.createElement("li");
    item.textContent = response;
    transcriptionsElement.appendChild(item);
  }
};

/**
 * Queue the processing of the pending chunks.
 *
 * @param {RecordingSession} s
 */
const enqueueSend = (s) => {
  s.sendQueue = s.sendQueue
    .then(() => sendPendingChunks(s))
    .catch((error) => reportError("Failed to send audio", error));
};

/**
 * Update the audio level from the audio stream, on each animation frame,
 * until the session is stopped.
 *
 * @param {RecordingSession} s
 */
const startAudioLevel = (s) => {
  const audioContext = new AudioContext();
  s.audioContext = audioContext;
  audioContext.resume().catch(() => {});
  const mediaStreamAudioSourceNode = audioContext.createMediaStreamSource(s.stream);
  const analyserNode = audioContext.createAnalyser();
  mediaStreamAudioSourceNode.connect(analyserNode);

  const pcmData = new Float32Array(analyserNode.fftSize);
  const onFrame = () => {
    analyserNode.getFloatTimeDomainData(pcmData);
    const sumSquares = pcmData.reduce((sum, amplitude) => sum + amplitude * amplitude, 0.0);
    audioLevel = Math.sqrt(sumSquares / pcmData.length);
    audioLevelElement.value = audioLevel;
    s.animationFrame = window.requestAnimationFrame(onFrame);
  };
  s.animationFrame = window.requestAnimationFrame(onFrame);
};

/**
 * Release all resources of the session (microphone, audio context, timers).
 *
 * @param {RecordingSession} s
 */
const releaseSession = (s) => {
  if (s.requestDataInterval) {
    clearInterval(s.requestDataInterval);
    s.requestDataInterval = null;
  }
  if (s.animationFrame !== null) {
    window.cancelAnimationFrame(s.animationFrame);
    s.animationFrame = null;
  }
  stopStream(s.stream);
  if (s.audioContext) {
    s.audioContext.close().catch(() => {});
    s.audioContext = null;
  }
  audioLevel = 0.0;
  audioLevelElement.value = 0.0;
};

/**
 * Handle the start button click: request the audio stream and start recording.
 */
const handleStartBtnClick = async () => {
  if (session) {
    return;
  }
  const format = getSelectedFormat();
  const mimeType = getSupportedMimeType(format);
  if (!mimeType) {
    reportError(`The '${format.id}' format is not supported by this browser`);
    return;
  }

  console.log("startBtn clicked");
  setRecordingState("starting");
  stopBtn.style.display = "block";
  startBtn.style.display = "none";
  audioSourceSelect.disabled = true;
  formatSelect.disabled = true;
  getSourceBtn.disabled = true;
  enableTranscriptionsElement.disabled = true;

  /** @type {MediaStream | null} */
  let stream = null;
  try {
    const deviceId = audioSourceSelect.value;
    stream = await navigator.mediaDevices.getUserMedia({
      audio: deviceId && deviceId !== "no-device" ? { deviceId } : true,
    });
    const recorder = new MediaRecorder(stream, { mimeType });

    /** @type {RecordingSession} */
    const s = {
      format,
      mimeType: recorder.mimeType || mimeType,
      apiCall: enableTranscriptionsElement.checked ? "transcribe" : "audio",
      stream,
      recorder,
      audioContext: null,
      requestDataInterval: null,
      animationFrame: null,
      pendingChunks: [],
      previousChunk: null,
      sendQueue: Promise.resolve(),
      stopped: new Promise((resolve) => {
        recorder.addEventListener("stop", () => resolve(), { once: true });
      }),
      hasMedia: false,
      chunksSent: 0,
      rawChunksSent: 0,
    };

    recorder.addEventListener("dataavailable", (e) => {
      if (e.data.size > 0) {
        s.pendingChunks.push(e.data);
        enqueueSend(s);
      }
    });
    recorder.addEventListener("error", (e) => {
      reportError("Recording error", /** @type {any} */ (e).error);
    });
    recorder.addEventListener("stop", () => {
      // The recorder may stop by itself (e.g. the device was disconnected)
      if (session === s && root.dataset.recordingState === "recording") {
        handleStopBtnClick();
      }
    });

    session = s;
    if (chunkingMode === "requestData") {
      recorder.start();
      s.requestDataInterval = setInterval(() => {
        if (recorder.state === "recording") {
          recorder.requestData();
        }
      }, chunkInterval);
    } else {
      recorder.start(chunkInterval);
    }
    startAudioLevel(s);

    root.dataset.mimeType = s.mimeType;
    formatInfo.textContent = `Recording format: ${format.label} (${s.mimeType})`;
    setRecordingState("recording");
  } catch (error) {
    reportError("Unable to start the recording", error);
    if (session) {
      releaseSession(session);
      session = null;
    } else if (stream) {
      stopStream(stream);
    }
    setRecordingState("idle");
    stopBtn.style.display = "none";
    startBtn.style.display = "block";
    audioSourceSelect.disabled = false;
    formatSelect.disabled = false;
    getSourceBtn.disabled = false;
    enableTranscriptionsElement.disabled = false;
  }
};

/**
 * Handle the stop button click: stop the recording, wait for the last chunk
 * to be sent and release all resources.
 */
const handleStopBtnClick = async () => {
  const s = session;
  if (!s || root.dataset.recordingState !== "recording") {
    return;
  }
  console.log("stopBtn clicked");
  setRecordingState("stopping");
  stopBtn.disabled = true;
  stopBtn.innerText = "Stopping…";

  if (s.requestDataInterval) {
    clearInterval(s.requestDataInterval);
    s.requestDataInterval = null;
  }
  if (s.recorder.state !== "inactive") {
    s.recorder.stop();
  }

  // The last `dataavailable` event is fired before the `stop` event
  await s.stopped;
  await s.sendQueue;

  releaseSession(s);
  session = null;
  stopBtn.innerText = 'Refresh to restart the demo! Recorded files are in the "records" folder.';
  setRecordingState("stopped");
};

// Inspect the audio level every 100ms.
let sameStateCount = 0;
let isSpeaking = false;

const audioLevelInterval = setInterval(() => {
  const audible = audioLevel > audioDetectionLevel;
  const wasSpeaking = isSpeaking;

  if (audible) {
    if (sameStateCount < audioDetectionCounter) {
      sameStateCount += 1;
    }
    if (sameStateCount >= audioMinDetectionCounter) {
      isSpeaking = true;
    }
  } else if (sameStateCount > 0) {
    sameStateCount -= 1;
  } else {
    isSpeaking = false;
  }
  if (isSpeaking !== wasSpeaking) {
    console.log("is speaking:", isSpeaking);
  }
}, 100);

// Stop the audio level detection after 15 minutes.
setTimeout(
  () => {
    clearInterval(audioLevelInterval);
  },
  60 * 15 * 1000,
);

// --- Initialization ----------------------------------------------------------

stopBtn.style.display = "none";
startBtn.disabled = true;
initFormats();
startBtn.addEventListener("click", handleStartBtnClick);
stopBtn.addEventListener("click", handleStopBtnClick);
getSourceBtn.addEventListener("click", refreshSources);

await refreshSources();

// Signal that initialization is complete and the buttons are wired up.
// The e2e tests wait for this marker instead of a fixed delay, which avoids
// a cold-start race where a click could land before the listeners exist.
root.dataset.appReady = "true";
