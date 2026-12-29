import * as sdk from "@ammora-protocol/sdk";
const need = ["AmmoraV4LaunchCurveClient","PreparedExactInputSwap","buildCreateAmmoraV4Launch","getAmmoraV4ConfigAtBlock","getAmmoraV4NextConfigId","parseAmmoraV4LaunchCreatedReceipt","parseAmmoraV4MigratedReceipt","verifyAmmoraV4CoreAtBlock","resolveAmmoraFinalizedHead","giwaSepoliaAutoRoute","giwaSepoliaAutoRouteDeployment","ammoraLaunchFactoryV4Abi","ammoraLaunchPoolV4Abi"];
const missing = need.filter((n) => !(n in sdk));
for (const m of ["getStateAtBlock","inspectExactInputAtBlock","planMigrateAtBlock"])
  if (typeof sdk.AmmoraV4LaunchCurveClient?.prototype?.[m] !== "function") missing.push("curveClient." + m);
console.log(missing.length ? "MISSING: " + missing.join(", ") : "All required exports found");
process.exit(missing.length ? 1 : 0);
