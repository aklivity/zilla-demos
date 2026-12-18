import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 4000);
const API = process.env.API;

const PETS = {
    "happy-paws": [
        { id: "hp-biscuit", name: "Biscuit", breed: "beagle", ageYears: 3, size: "medium", goodWithKids: true, notes: "Gentle, loves walks and naps" },
        { id: "hp-luna", name: "Luna", breed: "border-collie", ageYears: 2, size: "medium", goodWithKids: true, notes: "Very energetic, needs a garden" },
        { id: "hp-pepper", name: "Pepper", breed: "pug", ageYears: 6, size: "small", goodWithKids: false, notes: "Prefers a quiet home" }
    ],
    "northside": [
        { id: "ns-max", name: "Max", breed: "labrador", ageYears: 4, size: "large", goodWithKids: true, notes: "Friendly and calm" },
        { id: "ns-daisy", name: "Daisy", breed: "cavalier", ageYears: 1, size: "small", goodWithKids: true, notes: "Affectionate lap dog" },
        { id: "ns-rocky", name: "Rocky", breed: "husky", ageYears: 3, size: "large", goodWithKids: true, notes: "Escape artist, needs lots of exercise" }
    ]
};

const HEALTH = {
    "hp-biscuit": { vaccinated: true, neutered: true, conditions: [], lastCheckup: "2026-11-02", fitForAdoption: true },
    "hp-luna": { vaccinated: true, neutered: true, conditions: [], lastCheckup: "2026-10-14", fitForAdoption: true },
    "hp-pepper": { vaccinated: true, neutered: true, conditions: ["mild breathing issues"], lastCheckup: "2026-09-30", fitForAdoption: true },
    "ns-max": { vaccinated: true, neutered: true, conditions: ["hip dysplasia"], lastCheckup: "2026-11-20", fitForAdoption: true },
    "ns-daisy": { vaccinated: false, neutered: false, conditions: ["heart murmur under review"], lastCheckup: "2026-12-01", fitForAdoption: false },
    "ns-rocky": { vaccinated: true, neutered: true, conditions: [], lastCheckup: "2026-08-19", fitForAdoption: true }
};

const TENANTS = {
    "a6a0c1f4-7d2c-4c1a-9a51-0000000000ad": { address: "Flat 4, 12 Canal Street, London", landlord: "Riverside Lettings", petsAllowed: true, maxPetSize: "medium" }
};

const BREEDS = {
    "beagle": { size: "medium", energy: "moderate", temperament: "gentle, sociable", goodWithKids: true, flatFriendly: true },
    "border-collie": { size: "medium", energy: "very high", temperament: "clever, driven", goodWithKids: true, flatFriendly: false },
    "pug": { size: "small", energy: "low", temperament: "calm, stubborn", goodWithKids: true, flatFriendly: true },
    "labrador": { size: "large", energy: "high", temperament: "friendly, eager", goodWithKids: true, flatFriendly: false },
    "cavalier": { size: "small", energy: "moderate", temperament: "affectionate, quiet", goodWithKids: true, flatFriendly: true },
    "husky": { size: "large", energy: "very high", temperament: "independent, vocal", goodWithKids: true, flatFriendly: false }
};

const SLOTS = ["Saturday 11:00", "Saturday 14:30", "Sunday 10:00", "Sunday 15:00"];
let seq = 0;

function reply(res, status, body)
{
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

function shelters(req, res, url, body)
{
    const [, , shelter, resource] = url.pathname.split("/");
    const pets = PETS[shelter];
    if (!pets)
    {
        return reply(res, 404, { error: `unknown shelter ${shelter}` });
    }
    if (req.method === "GET" && resource === "pets")
    {
        const size = url.searchParams.get("size");
        const kids = url.searchParams.get("goodWithKids");
        return reply(res, 200, { pets: pets.filter(p => (!size || p.size === size) && (kids !== "true" || p.goodWithKids)) });
    }
    const pet = pets.find(p => p.id === body.petId);
    if (!pet)
    {
        return reply(res, 404, { error: `no pet ${body.petId} at ${shelter}` });
    }
    if (req.method === "POST" && resource === "applications")
    {
        return reply(res, 201, { applicationId: `${shelter}-app-${1000 + ++seq}`, status: "received", petId: pet.id });
    }
    if (req.method === "POST" && resource === "meetings")
    {
        return reply(res, 201, { meetingId: `${shelter}-meet-${1000 + ++seq}`, slot: SLOTS[seq % SLOTS.length], petId: pet.id });
    }
    reply(res, 404, { error: "not found" });
}

function route(req, res, body)
{
    const url = new URL(req.url, "http://api");
    const parts = url.pathname.split("/");
    if (API === "shelters" && parts[1] === "shelters")
    {
        return shelters(req, res, url, body);
    }
    if (API === "vets" && parts[1] === "pets" && parts[3] === "health")
    {
        const record = HEALTH[parts[2]];
        return record ? reply(res, 200, { petId: parts[2], ...record }) : reply(res, 404, { error: `no record for ${parts[2]}` });
    }
    if (API === "tenancy" && parts[1] === "tenants")
    {
        const tenancy = TENANTS[parts[2]];
        return tenancy ? reply(res, 200, { tenantId: parts[2], ...tenancy }) : reply(res, 404, { error: "no tenancy on record" });
    }
    if (API === "breeds" && parts[1] === "breeds")
    {
        const breed = BREEDS[parts[2]];
        return breed ? reply(res, 200, { breed: parts[2], ...breed }) : reply(res, 404, { error: `unknown breed ${parts[2]}` });
    }
    reply(res, 404, { error: "not found" });
}

createServer((req, res) =>
{
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", () =>
    {
        console.log(`${req.method} ${req.url}`);
        try
        {
            route(req, res, body ? JSON.parse(body) : {});
        }
        catch (error)
        {
            reply(res, 400, { error: error.message });
        }
    });
}).listen(PORT, () => console.log(`${API} api listening on ${PORT}`));
