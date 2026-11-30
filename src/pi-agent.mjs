// Helper agy runs on pi-agy-acp's behalf; it talks to the pi process over a unix socket.
//   mcp <socket>                     agy's stdio MCP server (token in PI_AGY_MCP_TOKEN), relayed to pi
import net from "node:net";

const [mode, ...rest] = process.argv.slice(2);

if (mode === "mcp") {
  const sock = net.connect(rest[0], () => {
    sock.write(JSON.stringify({ mcp: process.env.PI_AGY_MCP_TOKEN ?? "" }) + "\n");
    process.stdin.pipe(sock);
  });
  sock.pipe(process.stdout);
  sock.on("error", (err) => { process.stderr.write(`pi-agent: ${err.message}\n`); process.exit(1); });
  sock.on("close", () => process.exit(0));
  process.stdin.on("end", () => sock.end());
} else {
  process.stderr.write("usage: pi-agent mcp <socket>\n");
  process.exit(2);
}
