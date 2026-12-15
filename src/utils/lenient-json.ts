/**
 * Models write JSON by hand and get two things wrong all the time: a lone backslash inside a string
 * (a regex such as "/^\d+$/", a Windows path) and raw line breaks or tabs inside a string. Either
 * makes JSON.parse reject the whole answer, and with it an audit that took minutes. This rewrites
 * only those two mistakes, inside strings, and leaves valid JSON untouched.
 */
export function repairJsonText(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === "\\") {
      const next = text[i + 1];
      if (next !== undefined && '"\\/bfnrt'.includes(next)) {
        out += ch + next;
        i++;
      } else if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += text.slice(i, i + 6);
        i += 5;
      } else {
        // A backslash meant as a character
        out += "\\\\";
      }
      continue;
    }
    if (ch === '"') inString = false;
    if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else out += ch;
  }
  return out;
}

/** JSON.parse that also accepts the mistakes repairJsonText fixes. Throws like JSON.parse otherwise. */
export function parseLenientJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    const repaired = repairJsonText(text);
    if (repaired === text) throw err;
    return JSON.parse(repaired);
  }
}
