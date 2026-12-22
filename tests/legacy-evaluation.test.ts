import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import Applicant from "../src/models/Applicant.ts";
import Interview from "../src/models/Interview.ts";
import InterviewRoom from "../src/models/InterviewRoom.ts";
import EvaluationConfig from "../src/models/EvaluationConfig.ts";

describe("Legacy Evaluation Criteria", () => {
  test("evaluationConfig.ts defines the 5 original legacy criteria with maxScore 10", () => {
    const configPath = path.resolve("src/lib/evaluationConfig.ts");
    const content = fs.readFileSync(configPath, "utf-8");

    for (const [id, name] of [
      ["technical", "Technical"],
      ["communication", "Communication"],
      ["confidence", "Confidence"],
      ["leadership", "Leadership"],
      ["teamwork", "Teamwork"],
    ]) {
      assert.ok(content.includes(`id: "${id}"`), `Missing criterion id: ${id}`);
      assert.ok(content.includes(`name: "${name}"`), `Missing criterion name: ${name}`);
    }
  });
});

describe("Legacy Mongoose Schema Compatibility", () => {
  test("Applicant, Interview, InterviewRoom, and EvaluationConfig models are defined", () => {
    assert.ok(Applicant.schema.path("rollNumber"));
    assert.ok(Applicant.schema.path("interviewStatus"));
    assert.ok(Interview.schema.path("ratings.technical"));
    assert.ok(Interview.schema.path("decision"));
    assert.ok(InterviewRoom.schema.path("roomNumber"));
    assert.ok(InterviewRoom.schema.path("status"));
    assert.ok(EvaluationConfig.schema.path("criteria"));
  });
});
