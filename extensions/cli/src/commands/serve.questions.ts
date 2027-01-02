import {
  type AnswerSet,
  cleanText,
  type Question,
  type QuestionAnswer,
} from "@nextcli/ask-question";

import {
  type PendingQuestion,
  type QuestionAnsweredEvent,
  quizService,
} from "../services/QuizService.js";

export type { PendingQuestion };

const POLL_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAnswer(question: Question, value: unknown): QuestionAnswer {
  if (!isRecord(value)) throw new Error("Invalid answer");
  if (value.status === "skipped") {
    if ("selected" in value || "other" in value) {
      throw new Error("A skipped question cannot have an answer");
    }
    return { status: "skipped" };
  }
  if (
    value.status !== "answered" ||
    !Array.isArray(value.selected) ||
    (value.other !== undefined && typeof value.other !== "string")
  ) {
    throw new Error("Invalid answer");
  }

  // Use the offered labels in option order, as the terminal form does.
  const picks = new Set(value.selected);
  const selected = question.options
    .map((option) => option.label)
    .filter((label) => picks.has(label));
  if (selected.length !== value.selected.length) {
    throw new Error("Unknown or duplicate option");
  }
  const other = cleanText(value.other ?? "");
  const count = selected.length + Number(Boolean(other));
  if (count === 0 || (!question.multiSelect && count > 1)) {
    throw new Error("Invalid number of choices");
  }
  return other
    ? { status: "answered", selected, other }
    : { status: "answered", selected };
}

function parseAnswers({ set }: PendingQuestion, value: unknown): AnswerSet {
  if (!isRecord(value)) throw new Error("Invalid answer set");
  if (value.dismissed === true && !("answers" in value)) {
    return { dismissed: true };
  }
  const { answers } = value;
  if (
    value.dismissed !== false ||
    !Array.isArray(answers) ||
    answers.length !== set.questions.length
  ) {
    throw new Error("Answer or skip each question");
  }
  return {
    dismissed: false,
    answers: set.questions.map((question, i) =>
      parseAnswer(question, answers[i]),
    ),
  };
}

/** Only a client polling with question support can keep AskQuestion available. */
export class ServeQuestions {
  private timer?: NodeJS.Timeout;
  private disposed = false;
  private question: PendingQuestion | null = null;

  private onRequested = (question: PendingQuestion) => {
    this.question = question;
  };

  private onAnswered = ({ requestId }: QuestionAnsweredEvent) => {
    if (this.question?.requestId === requestId) this.question = null;
  };

  poll(): void {
    if (this.disposed) return;
    if (this.timer) {
      this.timer.refresh();
      return;
    }
    quizService.on("questionRequested", this.onRequested);
    quizService.on("questionAnswered", this.onAnswered);
    this.timer = setTimeout(() => this.disconnect(), POLL_TIMEOUT_MS).unref();
  }

  get pending(): PendingQuestion | null {
    return this.question;
  }

  answer(body: unknown): AnswerSet {
    const pending = this.question;
    if (!pending || !isRecord(body) || body.requestId !== pending.requestId) {
      throw new Error("No matching pending question");
    }
    const answers = parseAnswers(pending, body.answers);
    if (!quizService.answerQuestions(pending.requestId, answers)) {
      throw new Error("Question is no longer pending");
    }
    return answers;
  }

  private disconnect(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    quizService.off("questionRequested", this.onRequested);
    quizService.off("questionAnswered", this.onAnswered);
    // Skip rather than dismiss: the disconnected client won't reply in chat.
    const pending = this.question;
    this.question = null;
    if (pending) {
      quizService.answerQuestions(pending.requestId, {
        dismissed: false,
        answers: pending.set.questions.map(() => ({ status: "skipped" })),
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.disconnect();
  }
}
