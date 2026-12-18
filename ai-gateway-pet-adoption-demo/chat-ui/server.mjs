import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

const env = process.env;
const PORT = Number(env.PORT ?? 7860);
const PUBLIC_URL = env.PUBLIC_URL ?? "http://localhost:7860";
const KEYCLOAK_PUBLIC = env.KEYCLOAK_PUBLIC ?? "http://localhost:8080";
const KEYCLOAK_INTERNAL = env.KEYCLOAK_INTERNAL ?? "http://keycloak:8080";
const REALM = env.REALM ?? "pet-adoption";
const CLIENT_ID = env.CLIENT_ID ?? "chat-ui";
const CLIENT_SECRET = env.CLIENT_SECRET;
const ZILLA_A2A = env.ZILLA_A2A ?? "http://zilla:7117/a2a";
const KEYCLOAK_ADMIN = env.KEYCLOAK_ADMIN ?? "admin";
const KEYCLOAK_ADMIN_PASSWORD = env.KEYCLOAK_ADMIN_PASSWORD ?? "admin";
const OIDC = `/realms/${REALM}/protocol/openid-connect`;

const sessions = new Map();
const pending = new Map();

function claimsOf(token)
{
    try
    {
        return JSON.parse(Buffer.from(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    }
    catch
    {
        return {};
    }
}

function cookie(req, name)
{
    return (req.headers.cookie ?? "").split(";").map(c => c.trim().split("=")).find(([k]) => k === name)?.[1];
}

function redirect(res, location, headers = {})
{
    res.writeHead(302, { location, ...headers });
    res.end();
}

function json(res, status, body)
{
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

function login(res, url)
{
    const state = randomUUID();
    const consent = url.searchParams.get("consent") === "tenancy";
    pending.set(state, { consent, taskId: url.searchParams.get("taskId"), contextId: url.searchParams.get("contextId") });
    const auth = new URL(`${KEYCLOAK_PUBLIC}${OIDC}/auth`);
    auth.search = new URLSearchParams({
        client_id: CLIENT_ID,
        response_type: "code",
        redirect_uri: `${PUBLIC_URL}/callback`,
        scope: consent ? "openid tenancy:verify" : "openid",
        state
    });
    redirect(res, auth.toString());
}

async function callback(req, res, url)
{
    const state = pending.get(url.searchParams.get("state"));
    pending.delete(url.searchParams.get("state"));
    const resume = state?.taskId ? `&taskId=${encodeURIComponent(state.taskId)}&contextId=${encodeURIComponent(state.contextId ?? "")}` : "";
    if (!state || url.searchParams.get("error"))
    {
        const declined = state?.consent && url.searchParams.get("error") === "access_denied";
        redirect(res, declined ? `/?consent=declined${resume}` : `/?error=${encodeURIComponent(url.searchParams.get("error") ?? "sign-in failed")}`);
        return;
    }
    const response = await fetch(`${KEYCLOAK_INTERNAL}${OIDC}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: CLIENT_ID,
            client_secret: CLIENT_SECRET,
            redirect_uri: `${PUBLIC_URL}/callback`,
            code: url.searchParams.get("code")
        })
    });
    const tokens = await response.json();
    if (!tokens.access_token)
    {
        redirect(res, `/?error=${encodeURIComponent(tokens.error_description ?? "token request failed")}`);
        return;
    }
    const sid = cookie(req, "sid") ?? randomUUID();
    sessions.set(sid, { token: tokens.access_token, idToken: tokens.id_token });
    redirect(res, state.consent ? `/?consent=granted${resume}` : "/", { "set-cookie": `sid=${sid}; Path=/; HttpOnly; SameSite=Lax` });
}

async function resetConsent(session)
{
    const sub = claimsOf(session.token).sub;
    const admin = await (await fetch(`${KEYCLOAK_INTERNAL}/realms/master/protocol/openid-connect/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: KEYCLOAK_ADMIN, password: KEYCLOAK_ADMIN_PASSWORD })
    })).json();
    const response = await fetch(`${KEYCLOAK_INTERNAL}/admin/realms/${REALM}/users/${sub}/consents/${CLIENT_ID}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${admin.access_token}` }
    });
    console.log(`reset consent for ${sub}: ${response.status}`);
}

async function send(req, res, session, body)
{
    const { agent, text, taskId, contextId, data, stream = true } = JSON.parse(body);
    const parts = [{ text }];
    if (data)
    {
        parts.push({ data });
    }
    const message = { messageId: randomUUID(), role: "ROLE_USER", parts };
    if (taskId)
    {
        message.taskId = taskId;
    }
    if (contextId)
    {
        message.contextId = contextId;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const event = payload => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    try
    {
        const response = await fetch(`${ZILLA_A2A}/${agent}`, {
            method: "POST",
            headers: { "content-type": "application/json", "accept": stream ? "text/event-stream" : "application/json", "a2a-version": "1.0",
                "authorization": `Bearer ${session.token}` },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: stream ? "SendStreamingMessage" : "SendMessage", params: { message } }),
            signal: AbortSignal.timeout(120000)
        });
        if (response.ok && !stream)
        {
            const rpc = await response.json();
            const task = rpc.result?.task ?? rpc.result;
            event(rpc.error ? { error: rpc.error } : { statusUpdate: { taskId: task.id, contextId: task.contextId, status: task.status } });
            res.end();
            return;
        }
        if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream"))
        {
            const detail = await response.text();
            event({ gateway: { status: response.status, agent, detail: detail.slice(0, 300) } });
            res.end();
            return;
        }
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of response.body)
        {
            buffer += decoder.decode(chunk, { stream: true });
            let at;
            while ((at = buffer.indexOf("\n\n")) >= 0)
            {
                const frame = buffer.slice(0, at);
                buffer = buffer.slice(at + 2);
                const line = frame.split("\n").find(l => l.startsWith("data:"));
                if (line)
                {
                    const rpc = JSON.parse(line.slice(5));
                    event(rpc.error ? { error: rpc.error } : rpc.result);
                }
            }
        }
    }
    catch (error)
    {
        event({ gateway: { status: 0, agent, detail: error.message } });
    }
    res.end();
}

async function route(req, res, body)
{
    const url = new URL(req.url, PUBLIC_URL);
    const session = sessions.get(cookie(req, "sid"));

    if (url.pathname === "/")
    {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(await readFile(new URL("./public/index.html", import.meta.url)));
    }
    else if (url.pathname === "/login")
    {
        login(res, url);
    }
    else if (url.pathname === "/callback")
    {
        await callback(req, res, url);
    }
    else if (url.pathname === "/logout")
    {
        if (session && url.searchParams.has("reset"))
        {
            await resetConsent(session);
        }
        sessions.delete(cookie(req, "sid"));
        const logout = new URL(`${KEYCLOAK_PUBLIC}${OIDC}/logout`);
        logout.search = new URLSearchParams({ client_id: CLIENT_ID, post_logout_redirect_uri: `${PUBLIC_URL}/`,
            ...(session?.idToken ? { id_token_hint: session.idToken } : {}) });
        redirect(res, logout.toString(), { "set-cookie": "sid=; Path=/; Max-Age=0" });
    }
    else if (url.pathname === "/api/me")
    {
        const claims = session ? claimsOf(session.token) : {};
        json(res, 200, session
            ? { signedIn: true, name: claims.name ?? claims.preferred_username, scope: claims.scope, aud: claims.aud, exp: claims.exp }
            : { signedIn: false });
    }
    else if (url.pathname === "/api/send" && req.method === "POST")
    {
        if (!session)
        {
            json(res, 401, { error: "sign in first" });
            return;
        }
        await send(req, res, session, body);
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
    req.on("end", () => route(req, res, body).catch(error =>
    {
        console.error(error);
        if (!res.headersSent)
        {
            res.writeHead(500);
        }
        res.end();
    }));
}).listen(PORT, () => console.log(`chat UI on ${PUBLIC_URL}`));
