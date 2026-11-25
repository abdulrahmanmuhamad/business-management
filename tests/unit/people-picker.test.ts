import { describe, expect, it } from "vitest";
import { personChoices } from "../../apps/web/app/people-picker";

// Post-#190 audit FIN-06: people are chosen by id; same names get where they work, then a number.
describe("person choices", () => {
  it("keeps two people with the same name apart and one person at two stores together", () => {
    const choices = personChoices([
      { person_id: "b", name: "Maria", location_name: "Dolfield" },
      { person_id: "a", name: "Maria", location_name: "Crown Belair" },
      { person_id: "c", name: "Ali", location_name: "Crown Belair" },
      { person_id: "c", name: "Ali", location_name: "Liberty" }
    ]);
    expect(choices).toEqual([
      { id: "c", label: "Ali" },
      { id: "a", label: "Maria · Crown Belair" },
      { id: "b", label: "Maria · Dolfield" }
    ]);
  });
  it("numbers same names at the same store", () => {
    expect(personChoices([
      { person_id: "y", name: "Sam", location_name: "Liberty" },
      { person_id: "x", name: "Sam", location_name: "Liberty" }
    ]).map((item) => item.label)).toEqual(["Sam · Liberty (1)", "Sam · Liberty (2)"]);
  });
});
