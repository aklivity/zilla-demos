import { createServer } from "node:http";
import { createPublicKey, verify } from "node:crypto";

const env = process.env;
const PORT = Number(env.PORT ?? 8080);
const SLUG = env.AGENT_SLUG;
const WEATHER_API = env.WEATHER_API ?? "http://weather-api:4010";
const WATCH_CHECKS = Number(env.WATCH_CHECKS ?? 3);
const WATCH_INTERVAL_MS = Number(env.WATCH_INTERVAL_MS ?? 4000);
const JWKS_URL = env.JWKS_URL;

const card = {
    name: env.AGENT_NAME,
    description: env.AGENT_DESCRIPTION,
    supportedInterfaces: [{ url: env.AGENT_URL ?? `http://${SLUG}-agent:${PORT}/a2a/${SLUG}`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    version: "1.0.0",
    capabilities: { streaming: true, pushNotifications: true },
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

const CITIES = ["Amsterdam", "Berlin", "Lisbon", "London", "Madrid", "New York", "Paris", "Rome", "Tokyo", "Vienna"];
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const TERMINAL = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
const WATCH = /\b(alert|notify|watch|let me know)\b/i;

const tasks = new Map();
const bookings = [];
let seq = 0;
let jwks;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const textOf = message => (message?.parts ?? []).map(part => part.text ?? "").join(" ").trim();
const agentMessage = text => ({ messageId: `${SLUG}-msg-${++seq}`, role: "ROLE_AGENT", parts: [{ text }] });
const view = task => ({ id: task.id, contextId: task.contextId, status: task.status, artifacts: task.artifacts });

function hash(text)
{
    let h = 0;
    for (const c of text)
    {
        h = (h * 31 + c.charCodeAt(0)) >>> 0;
    }
    return h;
}

function citiesIn(text)
{
    return CITIES
        .map(city => ({ city, at: text.toLowerCase().indexOf(city.toLowerCase()) }))
        .filter(found => found.at >= 0)
        .sort((a, b) => a.at - b.at)
        .map(found => found.city);
}

function dateIn(text)
{
    const lower = text.toLowerCase();
    const date = new Date();
    if (lower.includes("tomorrow"))
    {
        date.setDate(date.getDate() + 1);
    }
    else
    {
        const day = DAYS.findIndex(name => lower.includes(name));
        if (day >= 0)
        {
            date.setDate(date.getDate() + ((day - date.getDay() + 7) % 7 || 7));
        }
    }
    return date.toISOString().slice(0, 10);
}

function weekday(date)
{
    return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
}

async function forecast(city, date)
{
    const response = await fetch(`${WEATHER_API}/forecast?city=${encodeURIComponent(city)}&date=${date}`);
    if (!response.ok)
    {
        throw new Error(`weather-api answered ${response.status}`);
    }
    return response.json();
}

function describe(f)
{
    return `${f.summary}, ${f.low_c} to ${f.high_c} °C, ${f.precipitation_pct}% chance of rain`;
}

function create(message, user)
{
    const id = `${SLUG}-task-${++seq}`;
    const task = {
        id,
        contextId: message.contextId ?? `${SLUG}-ctx-${seq}`,
        status: { state: "TASK_STATE_SUBMITTED" },
        artifacts: [],
        listeners: new Set(),
        configs: new Map(),
        user
    };
    tasks.set(id, task);
    return task;
}

function emit(task, result)
{
    for (const listener of [...task.listeners])
    {
        listener(result);
    }
}

function setStatus(task, state, note)
{
    if (TERMINAL.has(task.status.state))
    {
        return;
    }
    task.status = note ? { state, message: agentMessage(note) } : { state };
    emit(task, { statusUpdate: { taskId: task.id, contextId: task.contextId, status: task.status } });
}

function addArtifact(task, text, data)
{
    const artifactId = `art-${task.id}`;
    text = task.user ? `${text} (for ${task.user})` : text;
    task.artifacts = [{ artifactId, parts: data ? [{ text }, { data }] : [{ text }] }];
    const words = text.split(/(?<= )/);
    const size = Math.max(1, Math.ceil(words.length / 4));
    for (let i = 0; i < words.length; i += size)
    {
        const last = i + size >= words.length;
        const parts = [{ text: words.slice(i, i + size).join("") }];
        if (data && last)
        {
            parts.push({ data });
        }
        emit(task, { artifactUpdate: { taskId: task.id, contextId: task.contextId, append: i > 0, lastChunk: last,
            artifact: { artifactId, parts } } });
    }
}

async function weather(task, text)
{
    const city = citiesIn(text)[0];
    if (!city)
    {
        addArtifact(task, `I know the forecast for ${CITIES.join(", ")}. Which city?`);
        setStatus(task, "TASK_STATE_COMPLETED");
        return;
    }
    const date = dateIn(text);

    if (WATCH.test(text))
    {
        setStatus(task, "TASK_STATE_WORKING", `Watching the forecast for ${city} on ${weekday(date)}`);
        let last;
        for (let check = 1; check <= WATCH_CHECKS; check++)
        {
            await sleep(WATCH_INTERVAL_MS);
            if (TERMINAL.has(task.status.state))
            {
                return;
            }
            last = await forecast(city, date);
            setStatus(task, "TASK_STATE_WORKING", `Check ${check} of ${WATCH_CHECKS}: ${describe(last)}`);
        }
        const rain = last.precipitation_pct >= 40 || /rain|showers/i.test(last.summary);
        addArtifact(task, rain
            ? `Rain alert for ${city} on ${weekday(date)}: ${describe(last)}. Pack an umbrella.`
            : `No rain expected in ${city} on ${weekday(date)}: ${describe(last)}.`, last);
        setStatus(task, "TASK_STATE_COMPLETED");
        return;
    }

    setStatus(task, "TASK_STATE_WORKING", `Looking up ${city} on ${weekday(date)} with weather-api`);
    await sleep(600);
    const f = await forecast(city, date);
    addArtifact(task, `${city} on ${weekday(date)}: ${describe(f)}.`, f);
    setStatus(task, "TASK_STATE_COMPLETED");
}

async function flights(task, text)
{
    if (/\b(my bookings|which bookings|list bookings)\b/i.test(text))
    {
        addArtifact(task, bookings.length
            ? bookings.map(b => `${b.reference}: ${b.flight} ${b.from} to ${b.to} on ${b.date} for ${b.passenger}`).join("\n")
            : "No bookings yet.", { bookings });
        setStatus(task, "TASK_STATE_COMPLETED");
        return;
    }
    const [from, to] = citiesIn(text);
    if (!from || !to)
    {
        addArtifact(task, "Tell me where you fly from and to, for example: from London to Paris on Friday.");
        setStatus(task, "TASK_STATE_COMPLETED");
        return;
    }
    const date = dateIn(text);
    const passenger = (text.match(/\bfor ([A-Z][a-z]+(?: [A-Z][a-z]+)*)/) ?? [])[1] ?? "Traveler";
    const h = hash(`${from}:${to}:${date}`);
    setStatus(task, "TASK_STATE_WORKING", `Holding a seat from ${from} to ${to}`);
    await sleep(500);
    const booking = {
        reference: `FL-${1001 + bookings.length}`,
        flight: `ZA ${100 + (h % 900)}`,
        from,
        to,
        date,
        departs: `${String(6 + (h % 14)).padStart(2, "0")}:${String((h >>> 4) % 60).padStart(2, "0")}`,
        passenger,
        status: "confirmed"
    };
    bookings.push(booking);
    addArtifact(task, `Booked ${booking.flight} from ${from} to ${to} on ${weekday(date)}, departing ${booking.departs}, ` +
        `for ${passenger}. Reference ${booking.reference}.`, booking);
    setStatus(task, "TASK_STATE_COMPLETED");
}

function start(task, message)
{
    const work = SLUG === "flights" ? flights : weather;
    return work(task, textOf(message)).catch(error => setStatus(task, "TASK_STATE_FAILED", error.message));
}

function json(res, id, result, error)
{
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result }));
}

function events(res, id, task)
{
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const write = result => res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
    const listener = result =>
    {
        write(result);
        if (result.statusUpdate && TERMINAL.has(result.statusUpdate.status.state))
        {
            task.listeners.delete(listener);
            res.end();
        }
    };
    task.listeners.add(listener);
    res.on("close", () => task.listeners.delete(listener));
    write({ task: view(task) });
}

async function send(res, id, message, user)
{
    const task = create(message, user);
    const running = start(task, message);
    if (!WATCH.test(textOf(message)))
    {
        await running;
    }
    json(res, id, { task: view(task) });
}

function stream(res, id, message, user)
{
    const task = create(message, user);
    events(res, id, task);
    start(task, message);
}

function subscribe(res, id, task)
{
    if (TERMINAL.has(task.status.state))
    {
        json(res, id, undefined, { code: -32004, message: "Task is in a terminal state" });
        return;
    }
    events(res, id, task);
}

function pushConfig(task, configId)
{
    return { id: configId, taskId: task.id, ...task.configs.get(configId) };
}

async function claimsOf(header)
{
    const [head, payload, signature] = (/^Bearer (\S+)$/.exec(header ?? "")?.[1] ?? "").split(".");
    if (!signature)
    {
        return null;
    }
    try
    {
        jwks ??= (await (await fetch(JWKS_URL)).json()).keys;
        const jwk = jwks.find(key => key.kid === JSON.parse(Buffer.from(head, "base64url")).kid);
        const signed = jwk && verify("RSA-SHA256", Buffer.from(`${head}.${payload}`),
            createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(signature, "base64url"));
        const claims = signed ? JSON.parse(Buffer.from(payload, "base64url")) : null;
        const valid = claims && claims.iss === env.ISSUER && [claims.aud].flat().includes(env.AUDIENCE) &&
            claims.exp > Date.now() / 1000;
        return valid ? claims : null;
    }
    catch (error)
    {
        console.log(`token rejected: ${error.message}`);
        return null;
    }
}

async function route(req, res, body)
{
    const path = new URL(req.url, "http://agent").pathname;

    if (req.method === "GET" && path.endsWith("/.well-known/agent-card.json"))
    {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(card));
        return;
    }
    if (req.method !== "POST" || path !== `/a2a/${SLUG}`)
    {
        res.writeHead(404);
        res.end();
        return;
    }

    const claims = JWKS_URL ? await claimsOf(req.headers.authorization) : {};
    if (!claims)
    {
        res.writeHead(401, { "www-authenticate": `Bearer realm="${SLUG}"` });
        res.end();
        return;
    }
    const user = claims.name ?? claims.preferred_username ?? claims.sub;

    const { id, method, params = {} } = JSON.parse(body);
    const task = tasks.get(params.taskId ?? params.id);
    const configId = params.taskId ? params.id ?? params.configId : params.configId;
    const notFound = () => json(res, id, undefined, { code: -32001, message: "Task not found" });

    if (method === "SendMessage")
    {
        send(res, id, params.message, user);
    }
    else if (method === "SendStreamingMessage")
    {
        stream(res, id, params.message, user);
    }
    else if (!task)
    {
        notFound();
    }
    else if (method === "GetTask")
    {
        json(res, id, view(task));
    }
    else if (method === "CancelTask")
    {
        setStatus(task, "TASK_STATE_CANCELED", "Canceled by the caller");
        json(res, id, view(task));
    }
    else if (method === "SubscribeToTask")
    {
        subscribe(res, id, task);
    }
    else if (method === "CreateTaskPushNotificationConfig")
    {
        const created = params.configId ?? `cfg-${++seq}`;
        task.configs.set(created, params.config ?? {});
        json(res, id, pushConfig(task, created));
    }
    else if (method === "GetTaskPushNotificationConfig")
    {
        task.configs.has(configId) ? json(res, id, pushConfig(task, configId)) : notFound();
    }
    else if (method === "ListTaskPushNotificationConfigs")
    {
        json(res, id, { configs: [...task.configs.keys()].map(key => pushConfig(task, key)) });
    }
    else if (method === "DeleteTaskPushNotificationConfig")
    {
        task.configs.delete(configId);
        json(res, id, {});
    }
    else
    {
        json(res, id, undefined, { code: -32601, message: "Method not found" });
    }
}

createServer((req, res) =>
{
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", () => route(req, res, body));
}).listen(PORT, () => console.log(`${SLUG} agent listening on ${PORT}`));
