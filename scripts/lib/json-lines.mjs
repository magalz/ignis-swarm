export function readLines(stream, onLine, onEnd) {
  let open = "";
  let done = false;
  const finish = () => {
    if (done) return;
    if (open) onLine(open);
    if (done) return;
    done = true;
    onEnd?.();
  };
  stream.setEncoding("utf8");
  stream.on("data", (text) => {
    const parts = text.split("\n");
    parts[0] = open + parts[0];
    open = parts.pop();
    for (const line of parts) {
      if (done) return;
      onLine(line);
    }
  });
  stream.on("end", finish);
  stream.on("close", finish);
  return () => {
    done = true;
    stream.pause();
  };
}

/** One message as a line that `readLines` and `readline` both read whole. */
export function jsonLine(message) {
  const text = JSON.stringify(message).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  return `${text}\n`;
}
