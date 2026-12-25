"use client";

import { useEffect, useRef, useState } from "react";

const BARS = 40;
const RATES = [1, 1.5, 2];
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export default function VoiceMessage({ src }: { src: string }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [wave, setWave] = useState<{ peaks: number[]; length: number } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [rate, setRate] = useState(1);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const context = new AudioContext();
    fetch(src, { signal: controller.signal })
      .then(response => { if (!response.ok) throw new Error(); return response.arrayBuffer(); })
      .then(bytes => context.decodeAudioData(bytes))
      .then(buffer => {
        const data = buffer.getChannelData(0);
        const size = Math.max(1, Math.floor(data.length / BARS));
        const raw = Array.from({ length: BARS }, (_, i) => {
          const part = data.subarray(i * size, (i + 1) * size);
          return Math.sqrt(part.reduce((sum, v) => sum + v * v, 0) / (part.length || 1));
        });
        const max = Math.max(...raw, 0.001);
        setWave({ peaks: raw.map(v => v / max), length: buffer.duration });
      })
      .catch(() => undefined)
      .finally(() => void context.close());
    return () => controller.abort();
  }, [src]);

  const length = wave?.length ?? 0;
  const progress = length ? time / length : 0;

  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (!el.paused) { el.pause(); return; }
    document.querySelectorAll("audio").forEach(other => { if (other !== el) other.pause(); });
    el.playbackRate = rate;
    el.play().catch(() => setFailed(true));
  };

  return (
    <div className={`voice ${playing ? "is-playing" : ""}`}>
      <audio ref={audio} src={src} preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onTimeUpdate={e => setTime(e.currentTarget.currentTime)} onEnded={() => setTime(0)} onError={() => setFailed(true)} />
      <button type="button" className="voice-play" onClick={toggle} aria-label={playing ? "Пауза" : "Воспроизвести"}>{playing ? "❚❚" : "▶"}</button>
      <div className="voice-wave">
        {Array.from({ length: BARS }, (_, i) => (
          <i key={i} className={i / BARS < progress ? "heard" : ""} style={{ height: `${Math.max(12, (wave?.peaks[i] ?? 0) * 100)}%` }} />
        ))}
        <input type="range" min={0} max={length || 1} step={0.1} value={time} disabled={!length} aria-label="Перемотка"
          onChange={e => { const next = Number(e.target.value); if (audio.current) audio.current.currentTime = next; setTime(next); }} />
      </div>
      <span className="voice-time">{failed ? "Ошибка" : clock(playing || time ? time : length)}</span>
      <button type="button" className="voice-rate" aria-label="Скорость воспроизведения"
        onClick={() => { const next = RATES[(RATES.indexOf(rate) + 1) % RATES.length]; setRate(next); if (audio.current) audio.current.playbackRate = next; }}>{rate}×</button>
    </div>
  );
}
