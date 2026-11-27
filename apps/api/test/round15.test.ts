import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { todayIn, addDays } from "../src/lib/dates";

/** Round 15: lead approval, duplicate check, pipeline stages, lost reasons, converting with a suggested client, and project onboarding. */
const app = createApp();
const today = todayIn("Asia/Kolkata");
const T = "round15";
type Who = { token: string; id: string };
const api = (m: "get" | "post" | "put" | "delete", path: string, who?: Who) => {
  const r = request(app)[m](`/api/v1${path}`).set("X-Tenant", T);
  return who ? r.set("Authorization", `Bearer ${who.token}`) : r;
};
const login = async (email: string): Promise<Who> => {
  const r = await api("post", "/auth/login").send({ email, password: "password123" });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { token: r.body.accessToken, id: r.body.user.id };
};
let owner: Who, salesTl: Who, sales: Who, pm: Who, emp: Who;
const ids: Record<string, string> = {};
const list = async (name: string, who: Who) => (await api("get", `/lists/${name}`, who)).body as any[];

beforeAll(async () => {
  await request(app).post("/api/v1/public/signup").send({ companyName: "Round Fifteen", slug: T, name: "Ola", email: "ola@r15.test", password: "password123", seats: 30 });
  owner = await login("ola@r15.test");
  const p = await request(app).post("/api/v1/platform/login").send({ email: "owner@eszy.test", password: "platform-pass" });
  const tenants = await request(app).get("/api/v1/platform/tenants").set("Authorization", `Bearer ${p.body.accessToken}`);
  const tid = tenants.body.find((t: any) => t.slug === T).id;
  await request(app).put(`/api/v1/platform/tenants/${tid}`).set("Authorization", `Bearer ${p.body.accessToken}`).send({ planCode: "business", status: "active", seats: 50 });
  const roles = (await api("get", "/roles", owner)).body as any[];
  const role = (k: string) => roles.find((r) => r.key === k).id;
  const add = async (name: string, email: string, keys: string[]) => {
    const r = await api("post", "/users", owner).send({ name, email, roleIds: keys.map(role), password: "password123", joinedOn: addDays(today, -100) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return login(email);
  };
  salesTl = await add("Tina Sales TL", "tina@r15.test", ["sales_tl"]);
  sales = await add("Sam Sales", "sam@r15.test", ["sales"]);
  pm = await add("Pia PM", "pia@r15.test", ["project_manager"]);
  emp = await add("Eve Emp", "eve@r15.test", ["employee"]);
  ids.upwork = (await list("project-sources", owner)).find((s) => s.name === "Upwork").id;
  ids.website = (await list("services", owner)).find((s) => s.name === "Website").id;
  ids.retail = (await list("industries", owner)).find((s) => s.name === "Retail and e-commerce").id;
  ids.price = (await list("lost-reasons", owner)).find((s) => s.name === "Price too high").id;
});

describe("new leads wait for approval", () => {
  it("needs a name, one contact detail and the source", async () => {
    const r = await api("post", "/leads", sales).send({ company: "Nobody Ltd" });
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.error.fields)).toEqual(expect.arrayContaining(["email", "sourceId"]));
  });

  it("saves the global fields, names the lead from company and service, and tells the Sales TL", async () => {
    const r = await api("post", "/leads", sales).send({
      contactName: "Liam Murphy", company: "Greenleaf Co", email: "liam@greenleaf.ie", country: "ie", sourceId: ids.upwork, sourceDetail: "Job post: shop",
      direction: "outbound", industryId: ids.retail, serviceIds: [ids.website], estimatedValueMinor: 6000_00, budgetCurrency: "eur", consent: true, priority: "high", callerId: emp.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    ids.lead = r.body.id;
    expect(r.body).toMatchObject({ status: "pending_approval", title: "Greenleaf Co · Website", source: "Upwork", country: "IE", budget_currency: "EUR", direction: "outbound", consent: true });
    expect(r.body.consent_at).toBeTruthy();
    const notes = (await api("get", "/notifications", salesTl)).body;
    expect(JSON.stringify(notes)).toContain("Lead to approve: Greenleaf Co · Website");
    // The caller isn't told yet: the lead may still be rejected.
    expect(JSON.stringify((await api("get", "/notifications", emp)).body)).not.toContain("Greenleaf");
  });

  it("shows pending leads to the Sales TL, blocks work on them, and lets only approvers decide", async () => {
    expect((await api("get", "/leads?status=pending_approval", salesTl)).body.map((l: any) => l.id)).toContain(ids.lead);
    expect((await api("post", `/leads/${ids.lead}/calls`, sales).send({ outcome: "interested" })).status).toBe(400);
    expect((await api("put", `/leads/${ids.lead}`, sales).send({ status: "qualified" })).status).toBe(400);
    expect((await api("post", `/leads/${ids.lead}/approve`, sales).send({})).status).toBe(403);
    // The bringer can still fix details while it waits.
    expect((await api("put", `/leads/${ids.lead}`, sales).send({ phone: "+353 1 555 0142" })).status).toBe(200);
  });

  it("approves a lead into New and tells the caller", async () => {
    const r = await api("post", `/leads/${ids.lead}/approve`, salesTl).send({});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const l = (await api("get", `/leads/${ids.lead}`, sales)).body;
    expect(l).toMatchObject({ status: "new", caller_id: emp.id, reviewed_by: salesTl.id, reviewer_name: "Tina Sales TL", industry_name: "Retail and e-commerce", service_names: ["Website"] });
    expect(JSON.stringify((await api("get", "/notifications", emp)).body)).toContain("New lead to call");
  });

  it("rejects a lead with a required comment, and it can't be worked on after", async () => {
    const r = await api("post", "/leads", sales).send({ contactName: "Spam Bot", email: "offers@seo-blast.test", source: "Website form" });
    expect(r.status).toBe(200);
    expect((await api("post", `/leads/${r.body.id}/reject`, salesTl).send({ comment: "  " })).status).toBe(400);
    expect((await api("post", `/leads/${r.body.id}/reject`, salesTl).send({ comment: "Spam form submission" })).status).toBe(200);
    const l = (await api("get", `/leads/${r.body.id}`, sales)).body;
    expect(l).toMatchObject({ status: "rejected", rejection_comment: "Spam form submission" });
    expect((await api("post", `/leads/${r.body.id}/approve`, salesTl).send({})).status).toBe(400);
    expect((await api("put", `/leads/${r.body.id}`, sales).send({ notes: "x" })).status).toBe(400);
    expect(JSON.stringify((await api("get", "/notifications", sales)).body)).toContain("Spam form submission");
  });
});

describe("duplicate check", () => {
  it("finds a lead with the same email, phone or company, ignoring spaces and capitals", async () => {
    const byEmail = (await api("get", "/leads/duplicates?email=LIAM@greenleaf.ie", sales)).body;
    expect(byEmail.leads[0]).toMatchObject({ id: ids.lead, why: "same email" });
    const byCompany = (await api("get", "/leads/duplicates?company=green%20leaf%20co.", sales)).body;
    expect(byCompany.leads[0]).toMatchObject({ id: ids.lead, why: "same company" });
    const byPhone = (await api("get", `/leads/duplicates?phone=${encodeURIComponent("00353-1-5550142")}`, sales)).body;
    expect(byPhone.leads[0]).toMatchObject({ id: ids.lead, why: "same phone" });
    // A shared free email domain says nothing about the company.
    expect((await api("get", "/leads/duplicates?email=someone@gmail.com", sales)).body.leads).toHaveLength(0);
  });

  it("adds a duplicate enquiry to the existing lead instead of creating a second one", async () => {
    const r = await api("post", `/leads/${ids.lead}/enquiry`, sales).send({ contactName: "Liam Murphy", email: "liam@greenleaf.ie", notes: "Asked again via the website" });
    expect(r.status).toBe(200);
    expect((await api("get", `/leads/${ids.lead}`, sales)).body.notes).toContain("Asked again via the website");
  });
});

describe("pipeline stages", () => {
  it("moves through Qualified and Proposal sent by hand, and calls keep the later stage", async () => {
    expect((await api("post", `/leads/${ids.lead}/calls`, emp).send({ outcome: "interested", notes: "Intro call" })).body.status).toBe("contacted");
    expect((await api("put", `/leads/${ids.lead}`, sales).send({ status: "qualified" })).status).toBe(200);
    expect((await api("put", `/leads/${ids.lead}`, sales).send({ status: "proposal_sent" })).status).toBe(200);
    // A follow-up call on a lead with a proposal out keeps it there and sets the follow-up date.
    const r = await api("post", `/leads/${ids.lead}/calls`, emp).send({ outcome: "follow_up", nextFollowUpAt: `${addDays(today, 3)}T10:00:00.000Z` });
    expect(r.body.status).toBe("proposal_sent");
    expect((await api("put", `/leads/${ids.lead}`, sales).send({ status: "lost" })).status).toBe(400);
    expect((await api("put", `/leads/${ids.lead}`, sales).send({ status: "converted" })).status).toBe(400);
  });

  it("marks a lead lost with a reason from the list", async () => {
    const l = (await api("post", "/leads", sales).send({ contactName: "Max Weber", company: "Weber Haus", phone: "+49 30 555 0177", sourceId: ids.upwork })).body;
    await api("post", `/leads/${l.id}/approve`, salesTl).send({});
    expect((await api("post", `/leads/${l.id}/lost`, sales).send({ note: "x" })).status).toBe(400);
    expect((await api("post", `/leads/${l.id}/lost`, sales).send({ lostReasonId: ids.price, note: "Went with a freelancer" })).status).toBe(200);
    const got = (await api("get", `/leads/${l.id}`, sales)).body;
    expect(got).toMatchObject({ status: "lost", lost_reason_name: "Price too high", lost_note: "Went with a freelancer" });
    expect((await list("lost-reasons", owner)).find((x) => x.id === ids.price).lead_count).toBe(1);
  });

  it("wins the lead with a converted call and suggests the client with the same email domain", async () => {
    ids.client = (await api("post", "/clients", owner).send({ name: "Greenleaf Company", email: "accounts@greenleaf.ie", country: "IE" })).body.id;
    expect((await api("post", `/leads/${ids.lead}/calls`, sales).send({ outcome: "converted", notes: "Proposal signed" })).body.status).toBe("converted");
    const l = (await api("get", `/leads/${ids.lead}`, sales)).body;
    expect(l.converter_id).toBe(sales.id);
    expect(l.suggestedClient).toMatchObject({ id: ids.client, why: "email domain" });
  });
});

describe("client and project from the lead", () => {
  it("warns about a tax ID in the wrong format but keeps it, and clears it when not registered", async () => {
    const c = (await api("post", "/clients", owner).send({ name: "Kumo Design", country: "JP", taxId: "T1234567890123" })).body;
    expect(c.tax_id).toBe("T1234567890123");
    expect((await api("put", `/clients/${c.id}`, owner).send({ taxNotRegistered: true })).status).toBe(200);
    expect((await api("get", `/clients/${c.id}`, owner)).body).toMatchObject({ tax_not_registered: true, tax_id: "" });
  });

  it("asks the people who set up projects when the salesperson can't, with the form ready", async () => {
    const r = await api("post", `/leads/${ids.lead}/client`, sales).send({});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    ids.leadClient = r.body.id;
    expect(r.body.source_id).toBe(ids.upwork);
    expect((await api("post", "/projects", sales).send({ clientId: ids.leadClient, name: "x", type: "hourly", billingType: "postpaid", hourlyRateMinor: 0 })).status).toBe(403);
    const q = await api("post", `/leads/${ids.lead}/request-project`, sales).send({});
    expect(q.status).toBe(200);
    const n = ((await api("get", "/notifications", pm)).body as any[]).find((x) => x.kind === "lead.project_needed");
    expect(n.link).toBe(`/projects/new?clientId=${ids.leadClient}&leadId=${ids.lead}&salesUserId=${sales.id}`);
  });

  it("gives the PM the lead's details for the project form, though they can't open the lead", async () => {
    expect((await api("get", `/leads/${ids.lead}`, pm)).status).toBe(404);
    const f = (await api("get", `/leads/${ids.lead}/prefill`, pm)).body;
    expect(f).toMatchObject({ name: "Greenleaf Co · Website", source_id: ids.upwork, service_ids: [ids.website], bringer_id: sales.id, caller_id: emp.id });
    expect((await api("get", `/leads/${ids.lead}/prefill`, emp)).status).toBe(403);
  });

  it("creates the project with services, contracts and a checklist, then lets the salesperson tick items off", async () => {
    const p = await api("post", "/projects", pm).send({
      clientId: ids.leadClient, name: "Greenleaf Co · Website", type: "hourly", billingType: "postpaid", hourlyRateMinor: 0, leadId: ids.lead, salesUserId: sales.id,
      serviceIds: [ids.website], ndaStatus: "signed", msaStatus: "sent", onboarding: { kickoff: true, bogus: true },
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    ids.project = p.body.project.id;
    let d = (await api("get", `/projects/${ids.project}`, pm)).body;
    expect(d).toMatchObject({ service_names: ["Website"], nda_status: "signed", nda_signed_on: today, msa_status: "sent", msa_signed_on: null, onboarding: { kickoff: true } });
    expect(d.lead).toMatchObject({ id: ids.lead });
    expect((await api("get", `/leads/${ids.lead}`, sales)).body.status).toBe("onboarded");

    expect((await api("put", `/projects/${ids.project}/onboarding`, emp).send({ onboarding: { payment: true } })).status).toBe(404);
    expect((await api("put", `/projects/${ids.project}/onboarding`, sales).send({ onboarding: { team: true } })).status).toBe(400);
    const r = await api("put", `/projects/${ids.project}/onboarding`, sales).send({ msaStatus: "signed", msaSignedOn: addDays(today, -1), onboarding: { payment: true, kickoff: false } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    d = (await api("get", `/projects/${ids.project}`, pm)).body;
    expect(d).toMatchObject({ msa_status: "signed", msa_signed_on: addDays(today, -1), onboarding: { payment: true } });
    expect(d.onboarding.kickoff).toBeUndefined();
  });
});

describe("non-project time on the sheet", () => {
  it("logs no-work and meeting time without a project, with the project it was about, never billed", async () => {
    const day = (await api("get", `/sheets/day?date=${today}`, emp)).body;
    expect(day.projects).toHaveLength(0); // Eve isn't on any project
    const acts = day.nonProject.activities as any[];
    const waiting = acts.find((a) => a.name === "Waiting for client"), meeting = acts.find((a) => a.name === "Team meeting");
    expect(waiting.category).toBe("no_work");
    expect(meeting.category).toBe("inhouse");
    const r = await api("put", "/sheets/day", emp).send({ date: today, entries: [
      { projectId: day.nonProject.projectId, nonprojectActivityId: waiting.id, relatedProjectId: ids.project, minutes: 120, description: "Homepage feedback pending" },
      { projectId: day.nonProject.projectId, nonprojectActivityId: meeting.id, minutes: 60, description: "Sprint planning", category: "billable" },
    ] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const saved = (await api("get", `/sheets/day?date=${today}`, emp)).body.entries as any[];
    expect(saved.map((e) => [e.nonproject_activity, e.category, e.related_project_name])).toEqual([
      ["Waiting for client", "no_work", "Greenleaf Co · Website"], ["Team meeting", "inhouse", null],
    ]);
    // An activity is required, and the hidden project stays out of the project and client lists.
    expect((await api("put", "/sheets/day", emp).send({ date: today, entries: [{ projectId: day.nonProject.projectId, minutes: 30, description: "x" }] })).status).toBe(400);
    expect(((await api("get", "/projects", owner)).body as any[]).some((p) => p.id === day.nonProject.projectId)).toBe(false);
    expect(((await api("get", "/clients", owner)).body as any[]).some((c) => c.is_system)).toBe(false);
  });
});
