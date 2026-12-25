"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import EmojiPicker, { EmojiStyle, SuggestionMode, Theme } from "emoji-picker-react";
import ru from "emoji-picker-react/dist/data/emojis-ru.js";

type Pick = (emoji: string) => void;

export default function EmojiPanel({ onPick }: { onPick: Pick }) {
  return (
    <div onKeyDown={event => { if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault(); }}>
      <EmojiPicker onEmojiClick={data => onPick(data.emoji)} emojiData={ru} emojiStyle={EmojiStyle.NATIVE}
        suggestedEmojisMode={SuggestionMode.FREQUENT} theme={document.documentElement.dataset.theme === "light" ? Theme.LIGHT : Theme.DARK}
        width="min(340px, 90vw)" height={380} autoFocusSearch={false} previewConfig={{ showPreview: false }} />
    </div>
  );
}

export function ReactionMore({ onPick }: { onPick: Pick }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-label="Все эмодзи">＋</button>
      {open && createPortal(
        <div className="emoji-backdrop" onClick={() => setOpen(false)} onKeyDown={e => { if (e.key === "Escape") setOpen(false); }}>
          <div onClick={e => e.stopPropagation()}><EmojiPanel onPick={onPick} /></div>
        </div>, document.body)}
    </>
  );
}
