import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 4010);
const SUMMARIES = ["Sunny", "Partly cloudy", "Cloudy", "Light rain", "Showers", "Clear and cold", "Windy"];

function hash(text)
{
    let h = 0;
    for (const c of text.toLowerCase())
    {
        h = (h * 31 + c.charCodeAt(0)) >>> 0;
    }
    return h;
}

function forecast(city, date)
{
    const h = hash(`${city}:${date}`);
    const low = 2 + (h % 12);
    return {
        city,
        date,
        summary: SUMMARIES[h % SUMMARIES.length],
        high_c: low + 4 + (h % 7),
        low_c: low,
        precipitation_pct: (h >>> 3) % 90
    };
}

createServer((req, res) =>
{
    const url = new URL(req.url, "http://weather-api");
    const city = url.searchParams.get("city");

    if (req.method === "GET" && url.pathname === "/forecast" && city)
    {
        const date = url.searchParams.get("date") || new Date().toISOString().slice(0, 10);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(forecast(city, date)));
    }
    else
    {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
    }
}).listen(PORT, () => console.log(`weather api listening on ${PORT}`));
