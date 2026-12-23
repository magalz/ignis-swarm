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
  return `${JSON.stringify(message)}\n`;
}
