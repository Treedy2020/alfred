const maxLineBytes = 1024 * 1024;

// Frame bytes before decoding so chunk boundaries can split UTF-8 and long records can be discarded.
export async function* jsonLines(stream) {
  let line = 0;
  let parts = [];
  let size = 0;
  function finish() {
    line++;
    let record;
    if (size > maxLineBytes) {
      record = { line, error: 'Record exceeds 1 MiB' };
    } else {
      const content = Buffer.concat(parts, size).toString('utf8').trim();
      if (content) {
        try { record = { line, value: JSON.parse(content) }; }
        catch { record = { line, error: 'Invalid JSON' }; }
      }
    }
    size = 0;
    parts = [];
    return record;
  }
  for await (const data of stream) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      size += end - start;
      if (size <= maxLineBytes && end > start) parts.push(chunk.subarray(start, end));
      if (newline < 0) break;
      const record = finish();
      if (record) yield record;
      start = newline + 1;
    }
  }
  if (size) {
    const record = finish();
    if (record) yield record;
  }
}

export function writeRecord(stream, value) {
  return new Promise((resolve, reject) => {
    stream.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve());
  });
}
