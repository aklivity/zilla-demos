import { agentCard, callAgent, claimsOf, ConsentRequired, dataOf, log, mcp, narrate, serveAgent, textOf } from "./lib.mjs";

const SHELTERS = { "happy-paws": "Happy Paws Rescue", "northside": "Northside Dogs Trust" };

const card = agentCard("coordinator", "Adoption Coordinator",
    "Finds a dog that suits you across partner shelters, checks its health, verifies your tenancy and applies for you", [
        { id: "plan_adoption", name: "Plan an adoption", description: "Search the shelters, check health and tenancy, then apply and book a visit",
            tags: ["adoption", "pets"], examples: ["I'd like a calm, medium-sized dog that's good with kids. I live in a flat."] }
    ]);

function preferences(text)
{
    const lower = text.toLowerCase();
    return {
        size: ["small", "medium", "large"].find(s => lower.includes(s)),
        goodWithKids: /\b(kid|kids|child|children|family)\b/.test(lower),
        flat: /\b(flat|apartment)\b/.test(lower),
        calm: /\b(calm|quiet|relaxed|gentle|easy)\b/.test(lower)
    };
}

function score(pet, breed, prefs)
{
    let s = 0;
    if (prefs.flat)
    {
        s += breed.flatFriendly ? 2 : -3;
    }
    if (prefs.calm)
    {
        s += /very high|high/.test(breed.energy) ? -2 : 1;
    }
    if (prefs.goodWithKids)
    {
        s += pet.goodWithKids ? 1 : -5;
    }
    return s;
}

async function shortlist(ctl, text, token, state)
{
    const prefs = preferences(text);
    state.prefs = prefs;
    ctl.working("Searching Happy Paws and Northside");
    const searches = await Promise.allSettled(Object.keys(SHELTERS).map(shelter =>
        callAgent(shelter, "search_pets", { size: prefs.size, goodWithKids: prefs.goodWithKids }, text, token)));
    const pets = searches.flatMap(s => s.status === "fulfilled" ? s.value.data.pets ?? [] : []);
    searches.filter(s => s.status === "rejected").forEach(s => log(`search failed: ${s.reason.message}`));
    state.searched = pets.length;
    if (!pets.length)
    {
        return [];
    }

    ctl.working(`Found ${pets.length} dogs. Checking breed traits with the breeds tool`);
    const breeds = {};
    for (const breed of new Set(pets.map(p => p.breed)))
    {
        breeds[breed] = await mcp("breeds__get_breed", { breed }, token);
    }
    return pets
        .map(pet => ({ ...pet, breedTraits: breeds[pet.breed], score: score(pet, breeds[pet.breed], prefs) }))
        .filter(pet => pet.score >= 0)
        .sort((a, b) => b.score - a.score);
}

async function tenancyAndApply(ctl, token, state)
{
    const pet = state.chosen;
    ctl.working(`Checking your tenancy allows a ${pet.size} dog`);
    let tenancy;
    try
    {
        tenancy = await callAgent("tenancy", "verify_tenancy", { petSize: pet.size }, "Verify the tenancy for this adoption", token);
    }
    catch (error)
    {
        if (error instanceof ConsentRequired)
        {
            ctl.status("TASK_STATE_INPUT_REQUIRED",
                `${pet.name} looks like a great match. To apply, I need to verify your tenancy with your landlord. Do you allow that?`,
                { consent: { scope: "tenancy:verify", agent: "tenancy", reason: "Verify your tenancy with your landlord" } });
            return;
        }
        throw error;
    }
    state.tenancy = tenancy.data;
    if (!tenancy.data.tenancy?.ok)
    {
        ctl.complete(`${tenancy.text} So I haven't applied for ${pet.name}.`, { pet, tenancy: tenancy.data });
        return;
    }

    ctl.working(`Applying for ${pet.name} at ${SHELTERS[pet.shelter]}`);
    const application = await callAgent(pet.shelter, "submit_application", { petId: pet.id, applicantName: state.name },
        `Apply to adopt ${pet.name}`, token);
    ctl.working(`Booking a meet-and-greet with ${pet.name}`);
    const meeting = await callAgent(pet.shelter, "book_meeting", { petId: pet.id }, `Book a visit with ${pet.name}`, token);

    const facts = {
        adopter: state.name,
        dog: { name: pet.name, breed: pet.breed, age: pet.ageYears, size: pet.size, shelter: SHELTERS[pet.shelter], notes: pet.notes },
        health: state.health.health,
        tenancy: { address: tenancy.data.tenancy.address, landlord: tenancy.data.tenancy.landlord },
        application: application.data.application?.applicationId,
        meeting: meeting.data.meeting?.slot
    };
    const summary = `${pet.name}, a ${pet.ageYears}-year-old ${pet.breed.replace("-", " ")} at ${SHELTERS[pet.shelter]}, is your best match. ` +
        `City Vets says: ${state.health.text} Your tenancy is verified. ` +
        `Application ${facts.application} is submitted and your meet-and-greet is booked for ${facts.meeting}.`;
    const reply = await narrate("You are the adoption coordinator writing to the adopter.", facts, summary);
    ctl.complete(reply.text, { ...facts, model: reply.model, partners: {
        shelter: application.data.tokenAudience, vets: state.health.tokenAudience, tenancy: tenancy.data.tokenAudience } });
}

async function start(ctl, message, token, state)
{
    const claims = claimsOf(token);
    state.name = claims.name ?? claims.preferred_username ?? "Adopter";
    const ranked = await shortlist(ctl, textOf(message), token, state);
    if (!ranked.length)
    {
        ctl.complete(`I searched ${Object.values(SHELTERS).join(" and ")} but found no dog that suits your home right now.`);
        return;
    }
    for (const pet of ranked)
    {
        ctl.working(`Asking City Vets about ${pet.name} (${SHELTERS[pet.shelter]})`);
        const health = await callAgent("city-vets", "health_summary", { petId: pet.id, petName: pet.name },
            `Health summary for ${pet.name}`, token);
        if (health.data.health?.fitForAdoption)
        {
            state.chosen = pet;
            state.health = { text: health.text, ...health.data };
            break;
        }
        ctl.working(`City Vets says ${pet.name} isn't ready for adoption yet. Trying the next match`);
    }
    if (!state.chosen)
    {
        ctl.complete("Every matching dog still needs vet care before adoption. Try again in a few weeks.");
        return;
    }
    await tenancyAndApply(ctl, token, state);
}

async function resume(ctl, message, token, state)
{
    const decision = dataOf(message).consent ?? (/\b(no|decline|declined|deny)\b/i.test(textOf(message)) ? "declined" : "granted");
    if (decision === "declined")
    {
        ctl.complete(`No problem, I won't check your tenancy. Without it I can't apply for ${state.chosen.name}, ` +
            `but you can still visit ${SHELTERS[state.chosen.shelter]} to meet them.`, { pet: state.chosen, consent: "declined" });
        return;
    }
    ctl.working("Thanks, continuing with your consent");
    await tenancyAndApply(ctl, token, state);
}

serveAgent({ card, start, resume });
