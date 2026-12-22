// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * One function per rule `check`. Each returns an array of {location} — the rule supplies the
 * wording, so a checker never writes customer-facing prose and the two cannot drift.
 *
 * Every checker here is decidable from the project files alone. Nothing reads data, nothing
 * renders, nothing needs Power BI Desktop. The nine rules that need DAX inference or a fuzzy
 * threshold are deliberately absent: a heuristic presented beside a fact reads as a fact.
 *
 * The bar these have to clear is not "does it fire on a broken report". It is "does it stay
 * silent on Zebra's own shipped templates". Microsoft's PBIR validator returns two errors on an
 * untouched vendor template, and that is the failure this file exists to avoid repeating.
 *
 * The functions are in three files by what goes wrong, and the helpers they share in a fourth, so
 * that no file is too large to read in one pass. This file is the one to require: it puts the three
 * objects together in catalogue order.
 */
const shared = require("./checkers-shared.js");

const checkers = {
  ...require("./checkers-project.js"),
  ...require("./checkers-visuals.js"),
  ...require("./checkers-tmdl.js"),
};

const { ZEBRA, isZebra, isTable, isCards, obj, lit, blob, projections } = shared;
module.exports = { checkers, ZEBRA, isZebra, isTable, isCards, obj, lit, blob, projections };
