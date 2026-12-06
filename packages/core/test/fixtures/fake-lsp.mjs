// A stand-in language server that behaves like rust-analyzer after a save:
// quick diagnostics at once, then a "cargo check" reported as progress, then
// the full diagnostics when it ends.
let buf = Buffer.alloc(0);
const send = (m) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...m }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const diag = (uri, msgs) => send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: msgs.map((message, i) => ({ range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } }, severity: 1, message })) } });
process.stdin.on("data", (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const h = buf.indexOf("\r\n\r\n");
    if (h < 0) return;
    const len = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, h).toString())[1]);
    if (buf.length < h + 4 + len) return;
    const msg = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString());
    buf = buf.subarray(h + 4 + len);
    if (msg.method === "initialize") send({ id: msg.id, result: { capabilities: { textDocumentSync: 1 } } });
    else if (msg.method === "shutdown") send({ id: msg.id, result: null });
    else if (msg.method === "exit") process.exit(0);
    else if (msg.method === "textDocument/didSave") {
      const uri = msg.params.textDocument.uri;
      diag(uri, ["quick: syntax ok"]);
      setTimeout(() => send({ method: "$/progress", params: { token: "check", value: { kind: "begin", title: "cargo check" } } }), 200);
      setTimeout(() => {
        diag(uri, ["mismatched types: expected `u32`, found `&str`", "borrow of moved value: `cart`"]);
        send({ method: "$/progress", params: { token: "check", value: { kind: "end" } } });
      }, 1500);
    }
  }
});
