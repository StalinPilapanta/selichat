import { Fragment } from "react";

// http(s)://…, www.… o wa.me/…; la puntuación final (.,;:!?) y el cierre de paréntesis quedan fuera.
const URL_RE = /\b(?:https?:\/\/|www\.|wa\.me\/)[^\s<>"]*[^\s<>".,;:!?)\]}'»*_~]/gi;

/** Texto de un mensaje con sus enlaces clicables (se abren en otra pestaña). */
export function Linkify({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const url = m[0];
    const at = m.index ?? 0;
    if (at > last) parts.push(text.slice(last, at));
    const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    parts.push(
      <a
        key={at}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="break-all underline underline-offset-2 hover:opacity-80"
      >
        {url}
      </a>,
    );
    last = at + url.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <Fragment>{parts}</Fragment>;
}
