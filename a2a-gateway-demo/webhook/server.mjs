import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 9000);
const received = [];

function reply(res, status, body)
{
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

createServer((req, res) =>
{
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", () =>
    {
        const url = new URL(req.url, "http://webhook");

        if (req.method === "POST" && url.pathname.startsWith("/hooks/"))
        {
            let payload;
            try
            {
                payload = JSON.parse(body);
            }
            catch
            {
                payload = body;
            }
            const notification = {
                received: new Date().toISOString(),
                hook: url.pathname.slice("/hooks/".length),
                token: req.headers["x-a2a-notification-token"],
                authorization: req.headers.authorization,
                payload
            };
            received.push(notification);
            console.log(JSON.stringify(notification));
            reply(res, 200, {});
        }
        else if (req.method === "GET" && url.pathname === "/notifications")
        {
            const hook = url.searchParams.get("hook");
            reply(res, 200, received.filter(n => !hook || n.hook === hook));
        }
        else
        {
            reply(res, 404, { error: "not found" });
        }
    });
}).listen(PORT, () => console.log(`webhook listening on ${PORT}`));
