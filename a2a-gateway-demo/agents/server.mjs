import { createServer } from "node:http";

const env = process.env;
const PORT = Number(env.PORT ?? 8080);
const SLUG = env.AGENT_SLUG;
const MODEL = env.MODEL;
const TOOLKIT = env.TOOLKIT;
const LLM_URL = env.LLM_URL ?? "http://zilla:7161/v1/chat/completions";
const MCP_URL = env.MCP_URL ?? "http://zilla:7114/mcp";

const card = {
    name: env.AGENT_NAME,
    description: env.AGENT_DESCRIPTION,
    supportedInterfaces: [{ url: `http://${SLUG}-agent:${PORT}/a2a/${SLUG}`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    version: "1.0.0",
    capabilities: { streaming: true },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{
        id: SLUG,
        name: env.SKILL_NAME,
        description: env.SKILL_DESCRIPTION,
        tags: (env.SKILL_TAGS ?? "").split(",").filter(Boolean),
        examples: (env.SKILL_EXAMPLES ?? "").split("|").filter(Boolean)
    }]
};

const tasks = new Map();
let seq = 0;

const textOf = message => (message.parts ?? []).map(part => part.text ?? (part.data ? JSON.stringify(part.data) : "")).join("\n");
const view = task => ({ id: task.id, contextId: task.contextId, status: task.status, artifacts: task.artifacts });
const agentMessage = text => ({ messageId: `${SLUG}-msg-${++seq}`, role: "ROLE_AGENT", parts: [{ text }] });

async function mcp(auth, session, method, params)
{
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (auth)
    {
        headers.authorization = auth;
    }
    if (session)
    {
        headers["mcp-session-id"] = session;
    }
    const request = method.startsWith("notifications/") ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", id: ++seq, method, params };
    const response = await fetch(MCP_URL, { method: "POST", headers, body: JSON.stringify(request) });
    const body = await response.text();
    if (!response.ok && response.status !== 202)
    {
        throw new Error(`MCP ${method} failed with ${response.status}`);
    }
    const payload = body.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).pop() ?? body;
    const reply = payload ? JSON.parse(payload) : {};
    if (reply.error)
    {
        throw new Error(`MCP ${method}: ${reply.error.message}`);
    }
    return { result: reply.result, session: response.headers.get("mcp-session-id") ?? session };
}

async function openTools(auth)
{
    try
    {
        const init = await mcp(auth, undefined, "initialize",
            { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: `${SLUG}-agent`, version: "1.0.0" } });
        await mcp(auth, init.session, "notifications/initialized");
        const { result } = await mcp(auth, init.session, "tools/list", {});
        const tools = (result?.tools ?? []).filter(tool => tool.name.startsWith(`${TOOLKIT}__`));
        return { session: init.session, tools };
    }
    catch (error)
    {
        console.log(`${SLUG}: no tools (${error.message})`);
        return { session: undefined, tools: [] };
    }
}

async function chat(messages, tools)
{
    const request = { model: MODEL, max_tokens: 1024, messages };
    if (tools.length)
    {
        request.tools = tools.map(tool => ({
            type: "function",
            function: { name: tool.name, description: tool.description ?? "", parameters: tool.inputSchema ?? { type: "object" } }
        }));
    }
    const response = await fetch(LLM_URL, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.LLM_API_KEY}` },
        body: JSON.stringify(request)
    });
    const body = await response.text();
    if (!response.ok)
    {
        throw new Error(`LLM Gateway answered ${response.status}: ${body}`);
    }
    return JSON.parse(body).choices[0].message;
}

async function run(task, message, auth, progress)
{
    const { session, tools } = await openTools(auth);
    const messages = [
        { role: "system", content: `${env.INSTRUCTIONS} Today is ${new Date().toLocaleDateString("en-CA", { weekday: "long" })}, ${new Date().toISOString().slice(0, 10)}.` },
        { role: "user", content: textOf(message) }
    ];

    for (let turn = 0; turn < 5; turn++)
    {
        const reply = await chat(messages, tools);
        if (!reply.tool_calls?.length)
        {
            return reply.content ?? "";
        }
        messages.push({ role: "assistant", content: reply.content || null, tool_calls: reply.tool_calls });
        for (const call of reply.tool_calls)
        {
            if (task.status.state === "TASK_STATE_CANCELED")
            {
                return undefined;
            }
            progress(`Calling ${call.function.name} through the MCP Gateway`);
            let content;
            try
            {
                const args = JSON.parse(call.function.arguments || "{}");
                const { result } = await mcp(auth, session, "tools/call", { name: call.function.name, arguments: args });
                content = result?.structuredContent ? JSON.stringify(result.structuredContent)
                    : (result?.content ?? []).map(part => part.text ?? "").join("\n");
            }
            catch (error)
            {
                content = `Tool error: ${error.message}`;
            }
            messages.push({ role: "tool", tool_call_id: call.id, content });
        }
    }
    return "I could not finish this request.";
}

function create(message)
{
    const id = `${SLUG}-task-${++seq}`;
    const task = { id, contextId: message.contextId ?? `${SLUG}-ctx-${seq}`, status: { state: "TASK_STATE_WORKING" }, artifacts: [] };
    tasks.set(id, task);
    return task;
}

function finish(task, text, error)
{
    if (task.status.state === "TASK_STATE_CANCELED")
    {
        return;
    }
    if (error)
    {
        task.status = { state: "TASK_STATE_FAILED", message: agentMessage(error.message) };
    }
    else
    {
        task.status = { state: "TASK_STATE_COMPLETED" };
        task.artifacts = [{ artifactId: `art-${task.id}`, parts: [{ text }] }];
    }
}

function json(res, id, result, error)
{
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result }));
}

async function send(res, id, message, auth)
{
    const task = create(message);
    try
    {
        finish(task, await run(task, message, auth, () => {}));
    }
    catch (error)
    {
        finish(task, undefined, error);
    }
    json(res, id, { task: view(task) });
}

async function stream(res, id, message, auth)
{
    const task = create(message);
    const { id: taskId, contextId } = task;
    const emit = result => res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
    const status = () => emit({ statusUpdate: { taskId, contextId, status: task.status } });

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    emit({ task: { id: taskId, contextId, status: { state: "TASK_STATE_SUBMITTED" } } });
    task.status = { state: "TASK_STATE_WORKING", message: agentMessage(`Asking ${MODEL} through the LLM Gateway`) };
    status();

    try
    {
        const text = await run(task, message, auth, note =>
        {
            task.status = { state: "TASK_STATE_WORKING", message: agentMessage(note) };
            status();
        });
        finish(task, text);
        if (task.status.state === "TASK_STATE_COMPLETED")
        {
            const words = text.split(/(?<= )/);
            const size = Math.ceil(words.length / 4);
            for (let i = 0; i < words.length; i += size)
            {
                emit({ artifactUpdate: { taskId, contextId, append: i > 0, lastChunk: i + size >= words.length,
                    artifact: { artifactId: `art-${taskId}`, parts: [{ text: words.slice(i, i + size).join("") }] } } });
            }
        }
    }
    catch (error)
    {
        finish(task, undefined, error);
    }
    status();
    res.end();
}

function route(req, res, body)
{
    const path = new URL(req.url, "http://agent").pathname;
    const auth = req.headers.authorization;

    if (req.method === "GET" && path.endsWith("/.well-known/agent-card.json"))
    {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(card));
    }
    else if (req.method === "POST" && path === `/a2a/${SLUG}`)
    {
        const { id, method, params } = JSON.parse(body);
        const task = tasks.get(params?.id);

        if (method === "SendMessage")
        {
            send(res, id, params.message, auth);
        }
        else if (method === "SendStreamingMessage")
        {
            stream(res, id, params.message, auth);
        }
        else if (method === "GetTask" && task)
        {
            json(res, id, view(task));
        }
        else if (method === "CancelTask" && task)
        {
            task.status = { state: "TASK_STATE_CANCELED" };
            json(res, id, view(task));
        }
        else if (method === "GetTask" || method === "CancelTask")
        {
            json(res, id, undefined, { code: -32001, message: "Task not found" });
        }
        else
        {
            json(res, id, undefined, { code: -32601, message: "Method not found" });
        }
    }
    else
    {
        res.writeHead(404);
        res.end();
    }
}

createServer((req, res) =>
{
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", () => route(req, res, body));
}).listen(PORT, () => console.log(`${SLUG} agent listening on ${PORT}`));
