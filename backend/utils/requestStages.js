// Who has to approve each kind of program request, in order. UG Projects is no
// longer an approver: they follow requests on their pages, and they start two
// kinds themselves (a guide change and removing a project), which the
// Assistant Dean decides.
//
//   enrollment (new project)  guide (accepts first, on their own page) -> Assistant Dean
//   drop / switch             guide -> Assistant Dean
//   guide_change              proposed new guide -> Assistant Dean
//   topic_change              guide
//   delete (by UG Projects)   Assistant Dean
//
// Requests made under the old chain can still be waiting at
// "pending_ugprojects"; they are treated as waiting on the Assistant Dean.

export const STAGE_OF_ROLE = { Faculty: "pending_faculty", AssistantDean: "pending_assistantdean" };

// Every status a request can be waiting at.
export const REVIEW_OPEN = ["pending_faculty", "pending_assistantdean", "pending_ugprojects"];
export const ALL_OPEN = REVIEW_OPEN;
// What the Assistant Dean's queue holds.
export const ASSISTANT_DEAN_STAGES = ["pending_assistantdean", "pending_ugprojects"];

const CHAIN = {
  enrollment: ["Faculty", "AssistantDean"],
  drop: ["Faculty", "AssistantDean"],
  switch: ["Faculty", "AssistantDean"],
  guide_change: ["Faculty", "AssistantDean"],
  topic_change: ["Faculty"],
  delete: ["AssistantDean"],
};

export const approversOf = (type) => CHAIN[type] || ["Faculty", "AssistantDean"];

// The status a request moves to once `role` approves it: the first approver
// in its chain who hasn't approved yet, or "approved" when none is left.
// Reading the history (not the current status) keeps requests from the old
// chain moving correctly too.
export function nextStatus(request, role) {
  const approved = new Set((request.history || []).filter((h) => h.action === "approved").map((h) => h.role));
  approved.add(role);
  const waiting = approversOf(request.type).find((r) => !approved.has(r));
  return waiting ? STAGE_OF_ROLE[waiting] : "approved";
}

// The first status of a request that `startedBy` has just made.
export const firstStatus = (type) => STAGE_OF_ROLE[approversOf(type)[0]];
