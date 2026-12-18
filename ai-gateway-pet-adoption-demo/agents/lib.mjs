import { createServer } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";

const env = process.env;
const ZILLA_MCP = env.ZILLA_MCP ?? "http://zilla:7114/mcp";
const ZILLA_LLM = env.ZILLA_LLM ?? "http://zilla:7161/v1/chat/completions";
const ZILLA_A2A = env.ZILLA_A2A ?? "http://zilla:7118/a2a";
const LLM_API_KEY = env.LLM_API_KEY ?? "";
const LLM_MODEL = LLM_API_KEY ? env.LLM_MODEL : "none";

const PAUSED = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED",
    "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"]);

let seq = 0;
const current = new AsyncLocalStorage();

function begin(kind, to, extra = {})
{
    const ctx = current.getStore();
    const hop = { id: `${env.AGENT_SLUG}-hop-${++seq}`, kind, from: env.AGENT_SLUG, to, ...extra };
    const started = Date.now();
    ctx?.hop({ ...hop, phase: "start" });
    return result => ctx?.hop({ ...hop, phase: "end", ms: Date.now() - started, ...result });
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const textOf = message => (message?.parts ?? []).map(part => part.text ?? "").join(" ").trim();
export const dataOf = message => Object.assign({}, ...(message?.parts ?? []).filter(part => part.data).map(part => part.data));

export function claimsOf(token)
{
    try
    {
        const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
        return JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
    }
    catch
    {
        return {};
    }
}

export function log(...args)
{
    console.log(new Date().toISOString().slice(11, 19), ...args);
}

export async function mcp(tool, args, token)
{
    const done = begin("mcp", tool);
    try
    {
        const result = await callTool(tool, args, token);
        done({ ok: true });
        return result;
    }
    catch (error)
    {
        done({ ok: false, status: error.status, error: error.message });
        throw error;
    }
}

async function callTool(tool, args, token)
{
    const headers = {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
        "authorization": `Bearer ${token}`
    };
    const post = async (body, session) =>
    {
        const response = await fetch(ZILLA_MCP, {
            method: "POST",
            headers: session ? { ...headers, "mcp-session-id": session } : headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000)
        });
        if (!response.ok && response.status !== 202)
        {
            throw Object.assign(new Error(`MCP ${body.method} answered ${response.status}`), { status: response.status });
        }
        const text = await response.text();
        const messages = response.headers.get("content-type")?.includes("text/event-stream")
            ? text.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)))
            : text ? [JSON.parse(text)] : [];
        return { session: response.headers.get("mcp-session-id") ?? session, result: messages.find(m => m.id === body.id) };
    };

    const init = await post({ jsonrpc: "2.0", id: ++seq, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: env.AGENT_SLUG, version: "1.0.0" } } });
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, init.session);
    const call = await post({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name: tool, arguments: args } }, init.session);
    if (call.result?.error)
    {
        throw new Error(`${tool}: ${call.result.error.message}`);
    }
    const result = call.result?.result ?? {};
    if (result.isError)
    {
        throw new Error(`${tool}: ${(result.content ?? []).map(c => c.text).join(" ")}`);
    }
    if (result.structuredContent)
    {
        return result.structuredContent;
    }
    const text = (result.content ?? []).map(c => c.text ?? "").join("");
    try
    {
        return JSON.parse(text);
    }
    catch
    {
        return { text };
    }
}

export async function narrate(role, facts, summary, attempt = 1)
{
    if (!LLM_API_KEY)
    {
        return { text: summary, model: "none" };
    }
    const done = begin("llm", LLM_MODEL);
    try
    {
        const response = await fetch(ZILLA_LLM, {
            method: "POST",
            headers: { "content-type": "application/json", "authorization": `Bearer ${LLM_API_KEY}` },
            body: JSON.stringify({
                model: LLM_MODEL,
                max_tokens: 300,
                messages: [
                    { role: "system", content: `${role} Reply in two or three friendly sentences, using only the facts given. ` +
                        "Do not invent names, dates or numbers." },
                    { role: "user", content: `FACTS: ${JSON.stringify(facts)}\nSUMMARY: ${summary}` }
                ]
            }),
            signal: AbortSignal.timeout(30000)
        });
        const body = await response.json();
        const text = body.choices?.[0]?.message?.content?.trim();
        if (!response.ok || !text)
        {
            throw new Error(`LLM answered ${response.status}: ${JSON.stringify(body).slice(0, 200)}`);
        }
        done({ ok: true, model: body.model ?? LLM_MODEL, tokens: body.usage?.total_tokens });
        return { text, model: body.model ?? LLM_MODEL };
    }
    catch (error)
    {
        done({ ok: false, error: error.message });
        if (attempt === 1 && error instanceof TypeError)
        {
            log(`narrate retrying after: ${error.message}`);
            return narrate(role, facts, summary, 2);
        }
        log(`narrate fell back to the summary: ${error.message}`);
        return { text: summary, model: "none" };
    }
}

export class ConsentRequired extends Error
{
    constructor(agent)
    {
        super(`${agent} needs consent`);
        this.agent = agent;
    }
}

export async function callAgent(agent, skill, args, text, token)
{
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "SendMessage", params: { message: {
        messageId: `${env.AGENT_SLUG}-out-${seq}`, role: "ROLE_USER", parts: [{ text }, { data: { skill, ...args } }] } } });
    const done = begin("a2a", agent, { skill });
    for (let attempt = 1; ; attempt++)
    {
        try
        {
            const response = await fetch(`${ZILLA_A2A}/${agent}`, {
                method: "POST",
                headers: { "content-type": "application/json", "accept": "application/json", "a2a-version": "1.0",
                    "authorization": `Bearer ${token}` },
                body,
                signal: AbortSignal.timeout(20000)
            });
            if (response.status === 403)
            {
                done({ ok: false, status: 403 });
                throw new ConsentRequired(agent);
            }
            const reply = await response.json();
            if (reply.error)
            {
                throw new Error(`${agent} answered ${reply.error.message}`);
            }
            const task = reply.result?.task ?? reply.result;
            if (task?.status?.state !== "TASK_STATE_COMPLETED")
            {
                throw new Error(`${agent} ended in ${task?.status?.state}: ${textOf(task?.status?.message)}`);
            }
            const parts = task.artifacts?.[0]?.parts ?? [];
            const data = Object.assign({}, ...parts.filter(p => p.data).map(p => p.data));
            done({ ok: true, status: response.status, audience: data.tokenAudience, scope: data.tokenScope, trace: data.trace });
            return { text: parts.map(p => p.text ?? "").join(""), data };
        }
        catch (error)
        {
            if (error instanceof ConsentRequired)
            {
                throw error;
            }
            if (attempt === 3 || error.name !== "TimeoutError")
            {
                done({ ok: false, error: error.message });
                throw error;
            }
            log(`${agent} timed out, retrying (attempt ${attempt + 1})`);
        }
    }
}

export function serveAgent({ card, start, resume })
{
    const tasks = new Map();
    const view = task => ({ id: task.id, contextId: task.contextId, status: task.status, artifacts: task.artifacts });

    const control = task => ({
        status(state, text, data)
        {
            const parts = [{ text }];
            if (data)
            {
                parts.push({ data });
            }
            task.note = text;
            task.status = { state, message: { messageId: `${card.slug}-msg-${++seq}`, role: "ROLE_AGENT", parts } };
            for (const listener of [...task.listeners])
            {
                listener({ statusUpdate: { taskId: task.id, contextId: task.contextId, status: task.status } });
            }
        },
        hop(hop)
        {
            if (hop.phase === "end")
            {
                const { phase, ...record } = hop;
                task.trace.push(record);
            }
            const status = { state: "TASK_STATE_WORKING", message: { messageId: `${card.slug}-msg-${++seq}`, role: "ROLE_AGENT",
                parts: [{ text: task.note ?? "" }, { data: { hop } }] } };
            for (const listener of [...task.listeners])
            {
                listener({ statusUpdate: { taskId: task.id, contextId: task.contextId, status } });
            }
        },
        working(text)
        {
            this.status("TASK_STATE_WORKING", text);
        },
        artifact(text, data)
        {
            const parts = data ? [{ text }, { data }] : [{ text }];
            task.artifacts = [{ artifactId: `art-${task.id}`, parts }];
            for (const listener of [...task.listeners])
            {
                listener({ artifactUpdate: { taskId: task.id, contextId: task.contextId, lastChunk: true, artifact: task.artifacts[0] } });
            }
        },
        complete(text, data)
        {
            const traced = { ...data, trace: task.trace };
            this.artifact(text, traced);
            this.status("TASK_STATE_COMPLETED", text, traced);
        },
        state: task.state
    });

    const run = (task, message, token, fn) =>
    {
        const ctl = control(task);
        task.trace = [];
        return current.run(ctl, () => fn(ctl, message, token))
            .catch(error =>
            {
                log(`task ${task.id} failed: ${error.stack}`);
                ctl.status("TASK_STATE_FAILED", error.message);
            });
    };

    const begin = (message, token) =>
    {
        const existing = message.taskId && tasks.get(message.taskId);
        if (existing && existing.status.state === "TASK_STATE_INPUT_REQUIRED" && resume)
        {
            return { task: existing, running: () => run(existing, message, token, (ctl, m, t) => resume(ctl, m, t, existing.state)) };
        }
        const id = `${card.slug}-task-${++seq}`;
        const task = { id, contextId: message.contextId ?? `${card.slug}-ctx-${seq}`, status: { state: "TASK_STATE_SUBMITTED" },
            artifacts: [], listeners: new Set(), state: {} };
        tasks.set(id, task);
        return { task, running: () => run(task, message, token, (ctl, m, t) => start(ctl, m, t, task.state)) };
    };

    const json = (res, id, result, error) =>
    {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result }));
    };

    const route = async (req, res, body) =>
    {
        const path = new URL(req.url, "http://agent").pathname;
        if (req.method === "GET" && path.endsWith("/.well-known/agent-card.json"))
        {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(card.json));
            return;
        }
        if (req.method !== "POST" || !path.startsWith("/a2a"))
        {
            res.writeHead(404);
            res.end();
            return;
        }
        const token = (req.headers.authorization ?? "").replace(/^Bearer /i, "");
        const { id, method, params = {} } = JSON.parse(body);
        const claims = claimsOf(token);
        log(`${method} aud=${JSON.stringify(claims.aud)} azp=${claims.azp} sub=${claims.sub} scope="${claims.scope ?? ""}"`);

        if (method === "SendMessage")
        {
            const { task, running } = begin(params.message, token);
            await running();
            json(res, id, { task: view(task) });
        }
        else if (method === "SendStreamingMessage")
        {
            const { task, running } = begin(params.message, token);
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            const write = result => res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
            const listener = result =>
            {
                write(result);
                if (result.statusUpdate && PAUSED.has(result.statusUpdate.status.state))
                {
                    task.listeners.delete(listener);
                    res.end();
                }
            };
            task.listeners.add(listener);
            res.on("close", () => task.listeners.delete(listener));
            write({ task: view(task) });
            running();
        }
        else if (method === "GetTask")
        {
            const task = tasks.get(params.id);
            task ? json(res, id, view(task)) : json(res, id, undefined, { code: -32001, message: "Task not found" });
        }
        else if (method === "CancelTask")
        {
            const task = tasks.get(params.id);
            if (!task)
            {
                json(res, id, undefined, { code: -32001, message: "Task not found" });
                return;
            }
            control(task).status("TASK_STATE_CANCELED", "Canceled by the caller");
            json(res, id, view(task));
        }
        else
        {
            json(res, id, undefined, { code: -32601, message: "Method not found" });
        }
    };

    const port = Number(env.PORT ?? 8080);
    createServer((req, res) =>
    {
        let body = "";
        req.on("data", chunk => body += chunk);
        req.on("end", () => route(req, res, body).catch(error =>
        {
            log(`request failed: ${error.stack}`);
            if (!res.headersSent)
            {
                res.writeHead(500);
            }
            res.end();
        }));
    }).listen(port, () => log(`${card.slug} agent listening on ${port}, LLM model ${LLM_MODEL}`));
}

export function agentCard(slug, name, description, skills)
{
    return {
        slug,
        json: {
            name,
            description,
            supportedInterfaces: [{ url: `http://${slug}:8080/a2a/${slug}`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
            version: "1.0.0",
            capabilities: { streaming: true },
            defaultInputModes: ["text/plain"],
            defaultOutputModes: ["text/plain"],
            skills
        }
    };
}
