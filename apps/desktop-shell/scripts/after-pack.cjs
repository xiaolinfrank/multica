"use strict";

const bundleDefaults = require("./bundle-defaults.cjs");
const bundleCliAndSkills = require("./bundle-cli-and-skills.cjs");
const patchMacUuids = require("./patch-mac-uuids.cjs");

/**
 * electron-builder `afterPack` hook: bundle IT defaults, the multica CLI and
 * its skill into Resources, then rewrite macOS `LC_UUID`s before code signing.
 */
async function afterPack(context) {
  await bundleDefaults(context);
  await bundleCliAndSkills(context);
  await patchMacUuids(context);
}

afterPack.default = afterPack;

module.exports = afterPack;
