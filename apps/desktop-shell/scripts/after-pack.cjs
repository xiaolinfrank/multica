"use strict";

const bundleDefaults = require("./bundle-defaults.cjs");
const bundleCliAndSkills = require("./bundle-cli-and-skills.cjs");

/**
 * electron-builder `afterPack` hook: bundle IT defaults, then the multica CLI
 * and the multica-cli skill (plus their bundle manifest) into Resources.
 */
async function afterPack(context) {
  await bundleDefaults(context);
  await bundleCliAndSkills(context);
}

afterPack.default = afterPack;

module.exports = afterPack;
