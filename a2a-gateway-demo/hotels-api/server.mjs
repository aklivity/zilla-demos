import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 4020);

const HOTELS = [
    { id: "paris-lumiere", name: "Hotel Lumiere", city: "Paris", stars: 4, price_eur: 210 },
    { id: "paris-seine", name: "Le Petit Seine", city: "Paris", stars: 3, price_eur: 140 },
    { id: "lisbon-alfama", name: "Casa Alfama", city: "Lisbon", stars: 4, price_eur: 160 },
    { id: "london-thames", name: "Thameside Inn", city: "London", stars: 3, price_eur: 180 },
    { id: "rome-forum", name: "Albergo del Foro", city: "Rome", stars: 4, price_eur: 190 }
];

const bookings = [];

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
        const url = new URL(req.url, "http://hotels-api");

        if (req.method === "GET" && url.pathname === "/hotels")
        {
            const city = (url.searchParams.get("city") ?? "").toLowerCase();
            reply(res, 200, HOTELS.filter(hotel => hotel.city.toLowerCase() === city));
        }
        else if (req.method === "POST" && url.pathname === "/bookings")
        {
            const request = JSON.parse(body || "{}");
            const hotel = HOTELS.find(h => h.id === request.hotel_id);
            if (!hotel)
            {
                reply(res, 404, { error: `unknown hotel ${request.hotel_id}` });
                return;
            }
            const booking = {
                booking_id: `HB-${1000 + bookings.length + 1}`,
                hotel_id: hotel.id,
                hotel: hotel.name,
                check_in: request.check_in,
                check_out: request.check_out,
                guests: request.guests ?? 1,
                status: "confirmed"
            };
            bookings.push(booking);
            reply(res, 201, booking);
        }
        else
        {
            reply(res, 404, { error: "not found" });
        }
    });
}).listen(PORT, () => console.log(`hotels api listening on ${PORT}`));
