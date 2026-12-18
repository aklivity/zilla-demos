import { agentCard, claimsOf, dataOf, mcp, narrate, serveAgent, textOf } from "./lib.mjs";

const SLUG = process.env.AGENT_SLUG;
const NAME = process.env.AGENT_NAME;

const SIZES = ["small", "medium", "large"];
const SIZE_RANK = { small: 1, medium: 2, large: 3 };

const describePet = p => `${p.name} (${p.breed.replace("-", " ")}, ${p.ageYears}, ${p.size})`;

const proof = (claims, model) => ({ actingFor: claims.sub, tokenAudience: claims.aud, tokenScope: claims.scope ?? "", issuedTo: claims.azp,
    agent: SLUG, model });

const SHELTER = {
    card: agentCard(SLUG, NAME, `${NAME}: search adoptable dogs, apply to adopt and book a meet-and-greet`, [
        { id: "search_pets", name: "Search pets", description: "Find adoptable dogs by size and whether they are good with children",
            tags: ["pets", "adoption", "search"], examples: ["Show me medium dogs that are good with kids"] },
        { id: "submit_application", name: "Submit application", description: "Apply to adopt a dog", tags: ["adoption"] },
        { id: "book_meeting", name: "Book meeting", description: "Book a meet-and-greet with a dog", tags: ["adoption"] }
    ]),
    async start(ctl, message, token)
    {
        const data = dataOf(message);
        const text = textOf(message).toLowerCase();
        const claims = claimsOf(token);
        const skill = data.skill ?? "search_pets";

        if (skill === "search_pets")
        {
            const size = data.size ?? SIZES.find(s => text.includes(s));
            const goodWithKids = data.goodWithKids ?? /\b(kid|kids|child|children)\b/.test(text);
            ctl.working(`Searching ${NAME} with the shelters tool`);
            const args = { shelter: SLUG };
            if (size)
            {
                args.size = size;
            }
            if (goodWithKids)
            {
                args.goodWithKids = true;
            }
            const { pets = [] } = await mcp("shelters__search_pets", args, token);
            const summary = pets.length
                ? `${NAME} has ${pets.length} matching dog${pets.length > 1 ? "s" : ""}: ${pets.map(describePet).join("; ")}.`
                : `${NAME} has no dogs matching that right now.`;
            const reply = await narrate(`You are the adoption assistant for ${NAME}.`, { pets }, summary);
            ctl.complete(reply.text, { shelter: SLUG, pets: pets.map(p => ({ ...p, shelter: SLUG })), ...proof(claims, reply.model) });
            return;
        }

        if (skill === "submit_application")
        {
            ctl.working(`Submitting the application to ${NAME}`);
            const application = await mcp("shelters__submit_application",
                { shelter: SLUG, petId: data.petId, applicantId: claims.sub, applicantName: data.applicantName ?? "Applicant" }, token);
            const summary = `${NAME} received the application ${application.applicationId} for ${data.petId}.`;
            ctl.complete(summary, { application, ...proof(claims, "none") });
            return;
        }

        if (skill === "book_meeting")
        {
            ctl.working(`Booking a meet-and-greet at ${NAME}`);
            const meeting = await mcp("shelters__book_meeting", { shelter: SLUG, petId: data.petId, applicantId: claims.sub }, token);
            const summary = `${NAME} booked meeting ${meeting.meetingId} on ${meeting.slot}.`;
            ctl.complete(summary, { meeting, ...proof(claims, "none") });
            return;
        }

        ctl.status("TASK_STATE_REJECTED", `${NAME} has no skill ${skill}`);
    }
};

const VETS = {
    card: agentCard(SLUG, NAME, "City Vets: health records for dogs in partner shelters", [
        { id: "health_summary", name: "Health summary", description: "Summarise a dog's vaccinations, conditions and fitness for adoption",
            tags: ["health", "vet"] }
    ]),
    async start(ctl, message, token)
    {
        const data = dataOf(message);
        const claims = claimsOf(token);
        ctl.working(`Reading the health record for ${data.petId}`);
        const health = await mcp("vets__get_health", { petId: data.petId }, token);
        const summary = `${data.petName ?? data.petId}: ${health.vaccinated ? "vaccinated" : "not vaccinated"}, ` +
            `${health.neutered ? "neutered" : "not neutered"}, ` +
            `${health.conditions.length ? `conditions: ${health.conditions.join(", ")}` : "no known conditions"}, ` +
            `last check-up ${health.lastCheckup}. ${health.fitForAdoption ? "Fit for adoption." : "Not yet fit for adoption."}`;
        const reply = await narrate("You are the City Vets health assistant.", health, summary);
        ctl.complete(reply.text, { health, ...proof(claims, reply.model) });
    }
};

const TENANCY = {
    card: agentCard(SLUG, NAME, "Tenancy reference service: confirms whether a tenant's landlord allows a pet", [
        { id: "verify_tenancy", name: "Verify tenancy", description: "Check the tenant's tenancy and the landlord's pet policy",
            tags: ["tenancy", "landlord"] }
    ]),
    async start(ctl, message, token)
    {
        const data = dataOf(message);
        const claims = claimsOf(token);
        ctl.working("Looking up the tenancy of the user in the token");
        const tenancy = await mcp("tenancy__get_tenancy", { tenantId: claims.sub }, token);
        const ok = tenancy.petsAllowed && (!data.petSize || SIZE_RANK[data.petSize] <= SIZE_RANK[tenancy.maxPetSize]);
        const summary = ok
            ? `Tenancy confirmed at ${tenancy.address}. ${tenancy.landlord} allows pets up to ${tenancy.maxPetSize} size.`
            : `${tenancy.landlord} does not allow a ${data.petSize} dog at ${tenancy.address}.`;
        const reply = await narrate("You are a tenancy reference assistant.", tenancy, summary);
        ctl.complete(reply.text, { tenancy: { ...tenancy, ok }, ...proof(claims, reply.model) });
    }
};

const agent = { "happy-paws": SHELTER, "northside": SHELTER, "city-vets": VETS, "tenancy": TENANCY }[SLUG];
serveAgent({ card: agent.card, start: agent.start });
