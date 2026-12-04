// What a panel evaluator may see of a project's evaluation rounds. Until a round is released
// (canstudentsee), each evaluator marks independently: they get only their own panel entry,
// not the guide's marks or remark or the other evaluators' marks and remarks.
// Released rounds are final and shown in full, as before.
export function evaluationsForEvaluator(evaluations, facultyId) {
    const me = String(facultyId);
    return evaluations.map((ev) => {
        const e = typeof ev.toObject === "function" ? ev.toObject() : {...ev};
        if (e.canstudentsee) return e;
        const own = (e.panelEvaluations || []).filter((pe) => String(pe.evaluator?._id || pe.evaluator) === me);
        return {...e, marksgiven: [], remark: undefined, panelEvaluations: own};
    });
}
