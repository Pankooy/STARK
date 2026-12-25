"use client";

import { useEffect, useState, type RefObject } from "react";

export default function JumpToLatest({ targetRef }: { targetRef: RefObject<HTMLDivElement | null> }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const box = targetRef.current;
    if (!box) return;
    const update = () => setVisible(box.scrollHeight - box.scrollTop - box.clientHeight > 240);
    const observer = new MutationObserver(update);
    observer.observe(box, { childList: true });
    box.addEventListener("scroll", update, { passive: true });
    const frame = requestAnimationFrame(update);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      box.removeEventListener("scroll", update);
    };
  }, [targetRef]);

  if (!visible) return null;
  return (
    <button type="button" className="jump-latest" aria-label="К последним сообщениям" title="К последним сообщениям"
      onClick={() => targetRef.current?.scrollTo({ top: targetRef.current.scrollHeight, behavior: "smooth" })}>↓</button>
  );
}
