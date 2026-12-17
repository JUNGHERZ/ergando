// A question to a human: human.ask. The runner handles the
// call itself (src/engine/runner.ts, src/engine/questions.ts): the run waits
// for the answer as it waits for an approval, its lease and its place in the
// pool free, and the answer comes back as the call's result. Here the tool is
// defined for the model. It changes nothing outside (class none), and only an
// agent that lists it has it.

import type { ToolRegistry } from "./registry.js";
import { ASK_TOOL } from "../registry/names.js";
import { CHOICE_MAX, CHOICES_MAX, CHOICES_MIN, QUESTION_MAX } from "../engine/questions.js";

export function registerHumanTools(reg: ToolRegistry): void {
  reg.register(
    {
      name: ASK_TOOL,
      description:
        "Stellt einem Menschen eine Frage und wartet auf die Antwort: Der Lauf hält an, kostet solange keine Tokens und belegt keinen Platz; die Freigebenden des Agenten sehen die Frage in Ergando und bekommen sie per Mail. Die Antwort kommt als Ergebnis dieses Aufrufs zurück, mit wer und wie geantwortet hat. Kommt bis zur `deadline` keine Antwort, sagt das Ergebnis das, und der Lauf geht ohne weiter. Nur fragen, was der Auftrag nicht selbst beantwortet; kurz, eindeutig, mit allem, was der Mensch zum Antworten braucht.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: `Die Frage, höchstens ${QUESTION_MAX} Zeichen` },
          choices: {
            type: "array",
            items: { type: "string" },
            description: `${CHOICES_MIN} bis ${CHOICES_MAX} Antworten zur Auswahl, je höchstens ${CHOICE_MAX} Zeichen; ohne sie antwortet der Mensch mit einem Text`,
          },
          deadline: {
            type: "string",
            description: "Bis wann gewartet wird: eine Dauer wie 4h oder 2d oder ein Zeitpunkt nach ISO-8601 mit Zeitzone; höchstens die längste Wartezeit des Agenten (Vorgabe und ohne Angabe 7 Tage)",
          },
        },
        required: ["question"],
      },
      effect: "read",
    },
    // The runner turns the call into a question; called any other way it does nothing
    async () => ({ ok: false, error: `${ASK_TOOL} wirkt nur in einem Lauf.` }),
  );
}
