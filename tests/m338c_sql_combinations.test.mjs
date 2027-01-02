import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {createRequire} from 'node:module'

// Composite predicate only. Independent operands stand for SQL columns and
// bound values. The test asserts a positive row and removes that row by
// inverting each conjunct individually, with all other terms unchanged.
const pg = false
const selected = {"crates/unleash-daemon/src/guard_runtime.rs":[[1720,14,"where"],[1997,42,"join_on"],[2025,14,"where"],[2040,14,"where"],[2056,14,"where"]],"crates/unleash-daemon/src/ipc/connectors.rs":[[987,11,"where"],[2338,19,"where"],[2392,19,"where"],[2446,19,"where"],[3437,15,"where"],[3937,11,"where"]],"crates/unleash-daemon/src/ipc/core_admin.rs":[[1977,14,"where"],[2165,14,"where"],[2173,14,"where"],[2743,10,"where"],[3368,41,"join_on"],[4025,41,"where"],[4591,10,"where"],[7731,60,"where"]],"crates/unleash-daemon/src/ipc/missions_conv.rs":[[1877,15,"where"],[2498,49,"join_on"],[2971,19,"where"],[3667,27,"where"],[4534,23,"where"],[4910,30,"where"],[4934,41,"where"],[4946,41,"where"],[5011,300,"where"],[5011,395,"where"],[5011,502,"where"],[5918,47,"where"],[5919,51,"where"],[5923,18,"where"],[5929,25,"where"]],"crates/unleash-daemon/src/ipc/skills_reports/bind_role.rs":[[211,57,"where"],[729,56,"where"],[742,46,"where"],[790,14,"where"],[1059,34,"join_on"],[1241,15,"where"]],"crates/unleash-daemon/src/ipc/skills_reports/commands_studio.rs":[[630,19,"where"],[821,19,"where"],[1020,19,"where"],[1260,11,"where"]],"crates/unleash-daemon/src/ipc/skills_reports/integration_publish.rs":[[383,15,"where"],[392,15,"where"],[403,15,"where"],[468,67,"where"],[753,19,"where"],[1158,11,"where"],[1182,15,"where"],[1196,15,"where"],[1205,15,"where"],[1517,19,"where"],[1786,19,"where"]],"crates/unleash-daemon/src/ipc/skills_reports/primitives.rs":[[195,11,"where"],[235,15,"where"],[300,15,"where"],[374,55,"where"],[390,15,"where"],[488,14,"where"],[523,11,"where"],[559,19,"where"],[961,15,"where"],[1250,19,"where"]],"crates/unleash-daemon/src/ipc/skills_reports/queries_knowledge.rs":[[397,23,"where"],[444,23,"where"]],"crates/unleash-daemon/src/ipc/skills_reports/studio_helpers.rs":[[539,15,"where"],[764,15,"where"],[794,15,"where"],[860,58,"where"],[872,15,"where"],[939,11,"where"]],"crates/unleash-daemon/src/ipc/skills_reports/worker_evidence.rs":[[374,61,"where"],[541,65,"where"]],"crates/unleash-daemon/src/ipc/skills_reports/worker_evidence_helpers.rs":[[358,15,"where"],[753,27,"where"],[884,27,"where"],[1326,39,"where"],[1845,15,"where"],[1863,19,"where"],[2452,32,"join_on"],[2463,19,"where"],[2538,32,"join_on"],[2699,19,"where"]],"crates/unleash-daemon/src/ipc/workflows_auto/automations.rs":[[735,14,"where"],[2608,48,"where"],[3635,53,"where"],[3750,10,"where"]],"crates/unleash-daemon/src/ipc/workflows_auto/common.rs":[[282,14,"where"],[311,18,"where"],[461,18,"where"],[802,14,"where"]],"crates/unleash-daemon/src/ipc/workflows_auto/replay_driver.rs":[[1484,26,"where"],[1488,26,"where"]],"crates/unleash-daemon/src/ipc/workflows_auto/workflows.rs":[[410,14,"where"],[1192,22,"where"],[1289,14,"where"],[2204,25,"where"],[2393,14,"where"],[2408,14,"where"],[2440,18,"where"]],"crates/unleash-daemon/src/terminal_service.rs":[[187,147,"join_on"],[187,760,"join_on"],[187,1291,"join_on"],[1733,100,"where"]],"crates/unleash-store/src/accounting_reconciliation.rs":[[208,14,"where"],[226,14,"where"],[573,26,"where"],[599,18,"where"],[625,22,"where"],[645,18,"where"],[717,25,"where"],[722,25,"where"],[790,14,"where"],[900,22,"where"],[914,22,"where"],[928,22,"where"],[941,22,"where"]],"crates/unleash-store/src/admission.rs":[[464,10,"where"],[533,18,"where"],[558,19,"where"],[598,151,"where"],[609,17,"where"],[614,17,"where"],[622,17,"where"],[674,287,"where"],[711,130,"join_on"],[711,231,"where"],[743,10,"where"],[1348,15,"where"],[1553,51,"where"],[1563,767,"where"],[1571,174,"where"],[1655,50,"where"],[1658,50,"where"],[1661,54,"where"],[1730,373,"where"],[1769,109,"join_on"],[1777,129,"where"],[1780,117,"where"],[1783,118,"where"],[1865,10,"where"],[1998,14,"where"],[2026,14,"where"],[2200,164,"where"],[2200,331,"where"]],"crates/unleash-store/src/admission/invocation_eligibility.rs":[[369,29,"join_on"],[370,38,"join_on"],[373,32,"join_on"],[385,49,"join_on"],[388,50,"join_on"],[405,15,"where"],[724,15,"where"],[772,38,"join_on"],[779,49,"where"],[830,38,"join_on"],[834,49,"where"],[1156,34,"join_on"],[1158,38,"join_on"],[1159,41,"join_on"],[1161,15,"where"],[1278,14,"where"]],"crates/unleash-store/src/admission/worker.rs":[[242,47,"where"],[274,28,"join_on"],[275,30,"join_on"],[277,38,"join_on"],[281,41,"join_on"],[282,37,"join_on"],[283,43,"join_on"],[386,10,"where"],[542,10,"where"],[547,10,"where"]],"crates/unleash-store/src/admission/worker/continuation.rs":[[158,57,"where"],[227,47,"where"],[309,39,"join_on"],[310,35,"join_on"],[348,10,"where"],[353,10,"where"]],"crates/unleash-store/src/admission/worker/neutralization.rs":[[651,11,"where"],[665,11,"where"]],"crates/unleash-store/src/admission/worker/output.rs":[[531,45,"where"],[551,38,"where"],[559,55,"where"],[600,53,"where"],[616,13,"where"],[660,30,"join_on"],[704,10,"where"],[720,10,"where"]],"crates/unleash-store/src/admission/worker/output/sequence.rs":[[275,28,"join_on"],[276,28,"join_on"],[277,28,"join_on"],[317,14,"where"],[411,10,"where"],[422,10,"where"],[443,52,"where"],[444,48,"where"],[445,57,"where"]],"crates/unleash-store/src/admission/worker/truth.rs":[[76,27,"where"],[202,23,"where"],[355,32,"join_on"],[543,54,"where"],[550,15,"where"],[982,14,"where"],[1044,15,"where"]],"crates/unleash-store/src/admission/worker/workflow_task.rs":[[335,18,"where"],[493,29,"join_on"],[494,38,"join_on"],[495,37,"join_on"]],"crates/unleash-store/src/agent_bootstrap.rs":[[130,55,"where"]],"crates/unleash-store/src/agent_creation.rs":[[298,32,"join_on"],[299,31,"join_on"],[303,10,"where"],[337,35,"join_on"]],"crates/unleash-store/src/agent_from_task.rs":[[311,34,"join_on"],[312,33,"join_on"],[317,11,"where"]],"crates/unleash-store/src/agent_governance.rs":[[61,10,"where"]],"crates/unleash-store/src/agent_projection.rs":[[69,31,"join_on"]],"crates/unleash-store/src/agent_role_projection.rs":[[43,10,"where"],[53,40,"join_on"],[54,18,"where"],[90,32,"join_on"],[98,14,"where"]],"crates/unleash-store/src/automations.rs":[[1706,18,"where"],[2010,47,"join_on"],[2874,10,"where"],[2891,14,"where"],[2966,14,"where"],[3227,14,"where"],[3254,48,"where"],[3256,55,"where"],[3290,39,"join_on"],[3424,10,"where"],[3453,14,"where"],[3458,14,"where"],[3482,39,"join_on"],[4011,16,"where"],[4109,14,"where"],[4149,10,"where"],[4232,49,"where"],[4249,53,"where"]],"crates/unleash-store/src/backup.rs":[[804,14,"where"],[815,14,"where"],[854,14,"where"],[975,14,"where"],[1044,14,"where"],[1089,46,"where"],[1182,14,"where"],[1259,51,"where"],[1277,14,"where"],[1518,26,"where"],[1524,26,"where"],[1530,26,"where"],[1648,22,"where"],[1747,81,"where"],[1756,18,"where"],[1836,26,"where"],[1843,30,"where"],[1893,81,"where"],[1899,138,"where"]],"crates/unleash-store/src/backup_requests.rs":[[226,80,"where"],[264,84,"where"],[375,64,"where"],[499,215,"where"],[581,116,"where"],[588,145,"where"],[651,127,"where"],[712,69,"where"],[765,108,"where"],[771,88,"where"],[785,434,"where"]],"crates/unleash-store/src/broker_writer.rs":[[159,124,"where"],[217,42,"join_on"],[218,28,"join_on"],[224,69,"where"],[530,46,"where"],[564,44,"where"],[572,70,"where"],[624,89,"where"],[994,133,"where"],[1256,100,"where"],[1277,30,"where"],[1534,172,"where"],[1722,101,"where"],[1830,159,"where"],[1879,72,"where"],[1903,171,"join_on"],[1903,234,"where"],[2008,18,"where"],[2133,430,"where"]],"crates/unleash-store/src/budgets.rs":[[240,14,"where"],[315,67,"where"],[326,14,"where"],[419,14,"where"],[487,14,"where"],[510,22,"where"],[586,138,"where"],[612,14,"where"],[644,18,"where"],[899,14,"where"],[922,18,"where"],[987,18,"where"]],"crates/unleash-store/src/commands.rs":[[1238,115,"where"],[1458,18,"where"],[1529,22,"where"],[1537,22,"where"],[1606,60,"where"],[1630,67,"where"],[1630,178,"where"],[1650,59,"where"],[1660,61,"where"],[1935,14,"where"],[1951,18,"where"],[3718,36,"where"],[3889,14,"where"],[3925,10,"where"],[3990,14,"where"],[4000,18,"where"],[4055,66,"where"],[4068,10,"where"]],"crates/unleash-store/src/connectors.rs":[[1977,26,"where"],[2013,22,"where"],[2072,26,"where"],[2091,27,"where"],[2200,23,"where"],[2219,27,"where"],[3190,11,"where"],[4417,15,"where"],[4898,11,"where"],[5342,129,"where"],[5348,129,"where"],[5354,129,"where"],[5451,15,"where"],[5558,11,"where"],[5586,15,"where"],[5593,15,"where"],[5737,11,"where"]],"crates/unleash-store/src/conversation_turns/admission.rs":[[23,75,"where"],[30,59,"where"],[48,10,"where"],[75,9,"where"],[328,80,"where"]],"crates/unleash-store/src/conversation_turns/broker.rs":[[25,141,"where"],[164,2,"where"]],"crates/unleash-store/src/conversation_turns/lifecycle.rs":[[52,80,"where"],[63,61,"where"],[79,63,"where"],[117,67,"where"],[164,16,"where"],[170,16,"where"],[261,10,"where"],[273,10,"where"],[292,10,"where"],[416,101,"where"],[420,78,"where"],[421,72,"where"],[424,61,"where"],[427,72,"where"],[434,96,"where"],[437,76,"where"],[455,64,"where"],[472,91,"where"],[474,63,"where"],[503,113,"where"],[508,85,"where"],[509,166,"where"],[569,75,"where"],[619,70,"where"]],"crates/unleash-store/src/conversation_turns/preparation.rs":[[83,177,"where"],[111,14,"where"],[227,92,"where"],[248,63,"where"],[250,80,"where"],[469,9,"where"],[476,72,"where"],[514,75,"where"]],"crates/unleash-store/src/conversation_turns/source.rs":[[98,94,"where"],[98,214,"where"]],"crates/unleash-store/src/conversations.rs":[[1169,18,"where"],[1414,15,"where"],[1587,11,"where"],[1664,18,"where"],[1701,11,"where"],[1892,15,"where"],[1928,11,"where"],[2018,14,"where"],[2251,70,"where"],[2724,37,"join_on"],[2755,33,"join_on"],[2786,11,"where"],[3015,15,"where"],[3059,15,"where"],[3116,11,"where"]],"crates/unleash-store/src/daemon_recovery.rs":[[354,14,"where"],[368,14,"where"],[489,14,"where"],[498,10,"where"],[513,10,"where"],[612,18,"where"],[760,22,"where"],[823,55,"where"]],"crates/unleash-store/src/daemon_recovery/classification.rs":[[48,10,"where"],[55,10,"where"],[79,14,"where"]],"crates/unleash-store/src/daemon_recovery/invocations.rs":[[87,12,"where"],[161,10,"where"],[165,61,"where"]],"crates/unleash-store/src/decisions.rs":[[633,53,"where"],[842,56,"where"],[964,11,"where"],[1232,22,"where"],[1259,22,"where"],[1289,14,"where"],[1303,14,"where"],[1319,14,"where"],[1342,22,"where"],[1366,22,"where"],[1397,14,"where"],[1416,14,"where"],[2032,47,"where"],[2460,15,"where"],[2509,34,"join_on"],[3650,50,"where"],[3706,50,"where"],[3756,19,"where"],[3785,23,"where"],[3830,22,"where"],[4028,11,"where"],[4093,11,"where"],[4173,15,"where"],[4220,40,"join_on"],[4222,15,"where"],[4284,11,"where"],[4365,42,"where"],[4454,15,"where"],[4529,15,"where"],[4810,19,"where"],[4929,14,"where"],[5345,19,"where"],[5509,11,"where"],[5649,46,"where"],[5714,15,"where"],[5732,18,"where"],[5836,19,"where"],[5868,14,"where"],[5872,14,"where"],[5925,14,"where"],[5949,25,"where"],[5961,25,"where"],[5980,56,"where"],[6122,15,"where"],[6202,22,"where"],[6286,15,"where"],[6343,18,"where"],[6392,11,"where"],[6501,62,"where"],[6528,56,"where"],[6537,18,"where"],[6561,18,"where"],[6575,18,"where"],[6592,56,"where"],[6606,18,"where"],[6626,26,"where"],[6632,26,"where"],[6712,15,"where"],[6870,15,"where"],[6945,11,"where"],[7082,11,"where"],[7090,11,"where"],[7098,11,"where"],[7109,11,"where"],[7218,11,"where"],[7271,11,"where"]],"crates/unleash-store/src/discovery.rs":[[75,18,"where"],[104,46,"where"]],"crates/unleash-store/src/discovery/decision.rs":[[345,34,"join_on"],[348,30,"join_on"],[349,32,"join_on"]],"crates/unleash-store/src/discovery/query.rs":[[47,46,"join_on"],[64,28,"where"],[330,35,"join_on"],[437,15,"where"],[441,15,"where"],[445,15,"where"],[449,15,"where"],[453,10,"where"]],"crates/unleash-store/src/discovery/receipt_read.rs":[[148,17,"join_on"],[149,19,"join_on"]],"crates/unleash-store/src/events.rs":[[140,67,"where"],[400,58,"where"],[486,14,"where"],[526,44,"where"],[563,73,"where"],[602,10,"where"],[635,10,"where"],[667,10,"where"],[688,22,"where"],[723,22,"where"],[731,22,"where"],[739,22,"where"],[920,76,"join_on"],[1029,49,"where"],[1034,44,"where"],[1039,47,"where"],[1044,41,"where"],[1319,14,"where"],[1323,14,"where"],[1336,14,"where"],[1340,14,"where"],[1376,10,"where"],[1378,10,"where"],[1380,10,"where"],[1404,14,"where"],[1422,18,"where"],[1428,18,"where"],[1434,18,"where"],[1440,18,"where"],[1446,18,"where"],[1563,24,"where"],[1688,18,"where"]],"crates/unleash-store/src/evidence_claims.rs":[[296,15,"where"],[699,53,"where"]],"crates/unleash-store/src/guided_setup.rs":[[1206,15,"where"],[1382,57,"where"]],"crates/unleash-store/src/initial_context.rs":[[238,21,"where"],[281,61,"where"]],"crates/unleash-store/src/integration_candidates.rs":[[272,42,"where"]],"crates/unleash-store/src/integration_preparation.rs":[[368,14,"where"],[411,10,"where"],[698,57,"where"],[796,39,"join_on"],[797,39,"join_on"]],"crates/unleash-store/src/integration_preparation/mandate.rs":[[64,33,"join_on"]],"crates/unleash-store/src/integration_publication.rs":[[754,19,"where"],[837,51,"where"],[1041,11,"where"],[1076,11,"where"],[1090,15,"where"],[1349,15,"where"],[1532,15,"where"],[1555,15,"where"],[1592,19,"where"],[1647,15,"where"],[1881,11,"where"],[1951,15,"where"],[2093,15,"where"],[2230,15,"where"]],"crates/unleash-store/src/knowledge_index.rs":[[1352,40,"where"],[1507,46,"where"],[1560,15,"where"],[1604,11,"where"],[1615,15,"where"],[1768,15,"where"],[2051,15,"where"],[2068,15,"where"],[2115,11,"where"],[2538,11,"where"],[2661,15,"where"],[2882,11,"where"]],"crates/unleash-store/src/leases.rs":[[124,14,"where"],[142,14,"where"],[163,10,"where"],[222,14,"where"],[238,14,"where"],[306,14,"where"]],"crates/unleash-store/src/mechanical_replay.rs":[[449,24,"where"],[726,22,"where"],[775,48,"join_on"],[777,14,"where"],[1059,22,"where"],[1075,22,"where"],[1179,22,"where"],[1380,18,"where"],[1420,21,"where"],[1584,48,"where"],[1592,48,"where"],[2210,10,"where"],[2339,60,"where"],[2386,20,"join_on"],[2390,20,"join_on"],[2393,18,"where"],[2446,18,"where"],[2504,46,"where"],[2515,14,"where"],[2521,14,"where"],[2600,54,"where"],[2659,14,"where"],[2693,14,"where"],[2849,10,"where"],[2858,10,"where"],[2925,14,"where"],[2958,14,"where"],[3004,14,"where"],[3148,14,"where"],[3179,13,"where"],[3255,32,"where"],[3267,10,"where"],[3306,13,"where"],[3391,13,"where"],[3569,42,"join_on"],[3570,36,"join_on"],[3656,14,"where"],[3706,13,"where"],[3711,13,"where"],[3717,13,"where"],[3722,13,"where"],[3979,10,"where"],[4032,10,"where"],[4063,18,"where"],[4068,18,"where"],[4075,18,"where"],[4087,10,"where"],[4364,10,"where"],[4392,14,"where"],[4411,10,"where"],[4424,10,"where"],[4464,10,"where"],[4473,10,"where"],[4478,10,"where"],[4557,10,"where"],[4599,13,"where"],[4726,14,"where"],[4841,14,"where"],[4886,10,"where"],[4899,10,"where"],[4920,10,"where"],[4971,10,"where"],[5094,14,"where"],[5105,51,"where"],[5114,14,"where"],[5125,51,"where"],[5269,14,"where"],[5298,10,"where"],[5382,69,"where"],[5386,63,"where"],[5495,10,"where"],[5560,16,"join_on"],[5592,36,"join_on"],[5596,14,"where"],[5636,13,"where"],[5996,14,"where"],[6019,14,"where"],[6117,10,"where"],[6141,10,"where"],[6167,37,"join_on"],[6168,14,"where"],[6195,23,"where"],[6302,13,"where"],[6327,18,"where"],[6335,18,"where"],[6393,36,"where"],[6432,10,"where"],[6563,38,"join_on"],[6564,13,"where"],[6627,69,"where"],[6818,14,"where"],[6841,13,"where"],[7012,14,"where"]],"crates/unleash-store/src/mission_scope.rs":[[308,10,"where"],[323,48,"where"]],"crates/unleash-store/src/model_policy_versions.rs":[[311,61,"where"],[537,57,"where"],[570,10,"where"]],"crates/unleash-store/src/model_selection_bindings.rs":[[229,61,"where"],[273,10,"where"],[321,61,"where"],[402,37,"join_on"],[405,32,"join_on"],[406,10,"where"],[442,32,"join_on"],[443,10,"where"],[471,26,"where"]],"crates/unleash-store/src/objects.rs":[[480,14,"where"],[495,14,"where"],[517,10,"where"],[533,79,"where"],[540,81,"where"],[565,238,"where"],[592,111,"where"],[625,122,"where"],[639,96,"where"],[750,10,"where"],[766,14,"where"],[787,14,"where"],[836,53,"where"],[850,14,"where"],[881,10,"where"],[934,40,"where"],[974,22,"where"],[1010,22,"where"],[1055,14,"where"],[1069,14,"where"],[1075,14,"where"],[1130,22,"where"],[1286,11,"where"]],"crates/unleash-store/src/persist_sync.rs":[[768,56,"where"]],"crates/unleash-store/src/projects_settings.rs":[[724,10,"where"],[1099,14,"where"],[1164,28,"where"],[1224,28,"where"],[1245,14,"where"],[1523,53,"where"]],"crates/unleash-store/src/provider_probe_connect.rs":[[725,261,"join_on"],[762,44,"where"],[769,70,"where"],[1151,392,"where"],[1199,257,"where"],[1363,82,"where"]],"crates/unleash-store/src/provider_probe_connect_disposition.rs":[[196,97,"join_on"],[196,157,"join_on"],[240,75,"where"],[350,14,"where"],[481,18,"where"],[490,18,"where"]],"crates/unleash-store/src/provider_probe_connect_observation.rs":[[730,71,"where"],[746,54,"where"],[860,10,"where"],[892,120,"where"],[909,29,"join_on"],[911,28,"join_on"],[922,178,"join_on"],[922,389,"join_on"]],"crates/unleash-store/src/provider_probe_generation/dispatch.rs":[[594,35,"join_on"],[595,38,"join_on"],[597,24,"join_on"],[598,10,"where"],[698,58,"where"]],"crates/unleash-store/src/provider_probe_generation/disposition.rs":[[378,10,"where"],[858,10,"where"],[887,58,"where"]],"crates/unleash-store/src/provider_probe_generation/placement.rs":[[480,58,"where"],[515,10,"where"],[602,26,"join_on"],[609,57,"where"],[737,23,"where"],[796,33,"join_on"],[800,33,"join_on"],[801,33,"join_on"],[940,56,"where"]],"crates/unleash-store/src/provider_probe_generation/placement/admission_handoff.rs":[[103,10,"where"]],"crates/unleash-store/src/provider_probe_generation/placement/remote.rs":[[399,10,"where"],[415,10,"where"],[490,14,"where"],[514,18,"where"]],"crates/unleash-store/src/provider_probe_generation/placement/user_managed_local.rs":[[501,18,"where"]],"crates/unleash-store/src/provider_probe_inventory_observation.rs":[[215,10,"where"],[234,29,"join_on"],[236,28,"join_on"],[251,25,"join_on"],[252,35,"join_on"],[267,35,"join_on"],[269,10,"where"],[534,47,"where"]],"crates/unleash-store/src/provider_probe_mandates.rs":[[327,46,"where"],[611,49,"where"],[637,55,"where"],[725,131,"where"]],"crates/unleash-store/src/provider_probes.rs":[[418,176,"where"],[544,53,"where"],[713,57,"where"],[819,44,"where"],[826,70,"where"],[1091,53,"where"],[1099,56,"where"],[1112,44,"where"],[1119,70,"where"],[1147,91,"where"],[1401,18,"where"],[1477,18,"where"],[1482,18,"where"],[1492,18,"where"],[1586,14,"where"],[1595,10,"where"],[1610,10,"where"]],"crates/unleash-store/src/provider_profile_validation.rs":[[295,83,"where"],[303,51,"where"],[312,79,"where"],[470,53,"where"],[553,224,"where"],[619,22,"where"]],"crates/unleash-store/src/provider_profile_validation/generation.rs":[[50,14,"where"],[59,35,"join_on"]],"crates/unleash-store/src/provider_profiles.rs":[[553,53,"where"],[608,51,"where"],[653,79,"where"],[731,285,"where"]],"crates/unleash-store/src/provider_service_launch.rs":[[655,46,"where"]],"crates/unleash-store/src/provider_service_launch/attested.rs":[[67,39,"join_on"],[68,42,"join_on"]],"crates/unleash-store/src/provider_service_launch/observation.rs":[[237,14,"where"]],"crates/unleash-store/src/recovery_ops.rs":[[465,18,"where"],[478,14,"where"],[488,22,"where"],[1466,72,"where"],[2211,18,"where"]],"crates/unleash-store/src/registry_studio.rs":[[1575,19,"where"],[2042,11,"where"],[2207,11,"where"],[2344,15,"where"],[2694,11,"where"]],"crates/unleash-store/src/reports.rs":[[1401,52,"where"]],"crates/unleash-store/src/restore.rs":[[835,80,"where"],[838,102,"where"],[858,76,"where"],[978,70,"where"],[1069,54,"where"],[2012,18,"where"],[2752,18,"where"],[2782,14,"where"],[2811,18,"where"],[2941,15,"where"]],"crates/unleash-store/src/role_model_policy.rs":[[60,34,"join_on"],[61,33,"join_on"],[243,26,"where"],[247,26,"where"],[423,37,"join_on"],[425,38,"join_on"],[438,15,"where"]],"crates/unleash-store/src/schema.sql":[[2251,2,"where"]],"crates/unleash-store/src/store.rs":[[775,14,"where"],[1312,22,"where"],[3038,26,"where"],[3109,22,"where"],[3359,72,"where"],[3398,76,"where"],[3407,75,"where"],[3443,18,"where"],[4028,35,"where"],[4137,14,"where"],[4232,14,"where"],[4241,14,"where"],[4294,14,"where"],[4302,14,"where"]],"crates/unleash-store/src/task_assignment.rs":[[233,31,"join_on"],[234,32,"join_on"],[237,32,"join_on"],[245,29,"join_on"],[251,33,"join_on"],[252,33,"join_on"],[282,17,"where"],[286,17,"where"],[389,40,"join_on"],[395,38,"join_on"],[599,50,"where"]],"crates/unleash-store/src/task_bundle.rs":[[481,26,"join_on"],[482,32,"join_on"],[488,26,"join_on"],[489,10,"where"],[543,10,"where"]],"crates/unleash-store/src/terminal_allocations.rs":[[278,102,"where"],[317,69,"where"],[320,68,"where"],[321,87,"where"],[325,126,"where"],[433,87,"where"],[437,146,"where"],[441,68,"where"],[442,159,"where"],[443,82,"where"],[445,94,"where"],[447,128,"where"],[528,18,"where"],[716,10,"where"],[857,36,"join_on"],[858,14,"where"],[945,14,"where"],[1043,14,"where"],[1079,10,"where"],[1164,82,"where"],[1165,81,"where"],[1215,284,"where"],[1303,74,"where"],[1342,82,"where"],[1348,71,"where"],[1494,10,"where"],[1649,116,"where"],[1653,87,"where"],[1665,78,"where"],[1690,100,"where"],[2125,141,"where"],[2184,240,"where"],[2235,80,"where"],[2268,53,"where"],[2280,77,"where"],[2297,277,"where"],[2321,79,"where"],[2592,234,"where"],[2636,88,"where"],[2670,81,"where"],[2814,109,"where"],[2930,93,"where"],[2937,146,"where"],[3014,138,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_acquisition_query.rs":[[290,55,"where"],[458,33,"join_on"],[636,54,"where"],[684,56,"where"],[797,48,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_control_history_validation.rs":[[154,81,"where"],[190,175,"where"],[218,161,"join_on"],[243,86,"where"],[360,200,"where"],[370,103,"where"],[398,200,"where"],[411,115,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_control_history_writer.rs":[[323,63,"where"],[330,192,"where"],[332,141,"where"],[480,400,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_expiry.rs":[[21,104,"where"],[26,61,"where"],[41,64,"where"],[133,111,"where"],[148,50,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_input_execution.rs":[[81,102,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_input_observation.rs":[[92,54,"where"],[112,147,"where"],[213,56,"where"],[242,143,"where"],[271,111,"where"],[327,104,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_input_writer.rs":[[127,100,"where"],[219,76,"where"],[244,61,"where"],[244,193,"where"],[300,54,"where"],[519,55,"where"],[565,100,"where"],[633,103,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_lifecycle.rs":[[49,39,"join_on"],[50,22,"where"],[145,62,"where"],[172,18,"where"],[195,18,"where"],[203,18,"where"],[269,55,"where"],[270,72,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_release.rs":[[67,77,"where"],[77,89,"where"],[77,221,"where"],[77,357,"where"],[137,139,"where"],[240,153,"join_on"],[240,272,"where"],[308,81,"where"],[367,102,"where"],[385,14,"where"],[514,50,"where"],[540,141,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_release_history.rs":[[227,55,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_release_history/disposition.rs":[[212,14,"where"],[356,10,"where"],[415,55,"where"],[525,33,"join_on"],[527,10,"where"],[587,59,"where"],[603,10,"where"],[665,10,"where"],[799,10,"where"],[816,10,"where"],[835,10,"where"],[881,10,"where"],[990,12,"where"],[1096,10,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_release_history/route.rs":[[436,55,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_release_history/seal.rs":[[312,38,"where"],[317,49,"where"],[376,10,"where"],[439,12,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_release_observation.rs":[[34,75,"where"],[35,123,"where"],[109,54,"where"],[144,64,"where"],[145,102,"where"],[146,120,"where"],[194,141,"where"],[232,120,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_release_recovery.rs":[[86,10,"where"],[123,10,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_renewal.rs":[[47,106,"where"],[186,63,"where"],[263,65,"where"],[428,153,"join_on"],[428,272,"where"],[450,79,"where"],[554,102,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_renewal_observation.rs":[[43,126,"where"],[236,54,"where"],[282,64,"where"],[284,120,"where"],[287,54,"where"],[311,55,"where"],[393,141,"where"],[433,120,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_renewal_recovery.rs":[[116,119,"where"],[169,146,"where"]],"crates/unleash-store/src/terminal_allocations/terminal_renewal_refusal.rs":[[247,40,"join_on"],[380,10,"where"],[539,10,"where"],[626,18,"where"],[687,18,"where"],[799,18,"where"]],"crates/unleash-store/src/workflow_activation.rs":[[202,10,"where"],[388,59,"where"]],"crates/unleash-store/src/workflow_draft.rs":[[149,51,"where"],[173,10,"where"],[254,14,"where"]],"crates/unleash-store/src/workflow_draft/derived.rs":[[174,35,"join_on"],[177,32,"join_on"],[178,10,"where"],[304,43,"where"]],"crates/unleash-store/src/workflow_late_binding.rs":[[387,15,"where"],[585,49,"where"],[819,56,"where"],[832,46,"where"]],"crates/unleash-store/src/workflow_publication/catalogue.rs":[[509,14,"where"]],"crates/unleash-store/src/workflow_run_creation.rs":[[488,10,"where"],[578,56,"where"]],"crates/unleash-store/src/workflow_run_plan.rs":[[511,34,"join_on"],[572,35,"join_on"],[575,32,"join_on"],[689,14,"where"],[775,87,"where"],[799,53,"where"],[863,12,"where"],[864,54,"where"],[1044,15,"where"],[1101,19,"where"],[1305,15,"where"],[1406,32,"join_on"],[1407,10,"where"],[1533,22,"where"],[2275,59,"where"],[2276,59,"where"],[2580,19,"where"]],"crates/unleash-store/src/workflow_run_projection.rs":[[223,10,"where"],[548,39,"where"],[575,10,"where"],[605,18,"where"]],"crates/unleash-store/src/workflow_run_start.rs":[[264,15,"where"]],"crates/unleash-store/src/workflow_run_step_facts.rs":[[86,5,"where"],[103,19,"join_on"],[116,19,"join_on"],[129,19,"join_on"]],"crates/unleash-store/src/workflow_simulations.rs":[[1773,52,"where"],[1878,14,"where"],[2443,10,"where"],[2457,10,"where"],[2462,10,"where"],[2482,56,"where"],[2489,14,"where"],[2504,14,"where"],[2589,225,"where"],[2603,104,"where"],[2625,13,"where"],[2637,13,"where"],[2652,44,"where"],[2672,44,"where"],[2877,14,"where"]],"crates/unleash-store/src/workflow_validation.rs":[[277,14,"where"]],"crates/unleash-store/src/workflow_validation_registry.rs":[[76,42,"join_on"]],"crates/unleash-store/src/worktree_registry.rs":[[23,14,"where"]]}
const root = process.env.M338_SOURCE_ROOT || process.cwd()
let db
if(pg){
 const {PGlite}=createRequire(resolve(process.env.M338_PGLITE_ROOT,'package.json'))('@electric-sql/pglite')
 db=new PGlite()
} else {
 const {DatabaseSync}=await import('node:sqlite')
 db=new DatabaseSync(':memory:')
}
test.after(async()=>await db.close())
const ident='[a-zA-Z_][a-zA-Z_0-9]*'
const field='(?:'+ident+'\\.)?'+ident
const ph='(?:\\$[0-9]+|\\?[0-9]*|:'+ident+'|%s|%\\('+ident+'\\)s)'
const cast='(?:::(?:text|uuid|bigint|int|integer|boolean|varchar)){0,2}'
const variable='(?:'+field+'|'+ph+')'+cast
const constant="(?:'[-. A-Za-z_0-9]*'|-?[0-9]+|TRUE|FALSE)"
const bad=/secret|password|credential|signature|digest|algorithm|cipher|fingerprint|sha\d|access_token|jwt|auth_|authorization|privilege|bearer|session_user|current_user|current_role|rolname|scim_/i
const reserved=/^(?:true|false|null|current_timestamp|now|select|any|all|check|when|as|and|or|if|else|then|where|with|on|table|end|range|in|by|group|order|raise|between|is|do|set|from|ts|using|index|cast|new|old|user|current|returning|into|union|isnull|insert|delete|update|join|execute|load|pragma|like|add|not|distinct|values)$/i
const refRE=new RegExp('^('+field+'|'+ph+')('+cast+')$','i')
const constRE=new RegExp('^'+constant+'$','i')
const cmpRE=new RegExp('^('+variable+')\\s*(=|<>|!=|>=|<=|>|<)\\s*('+variable+'|'+constant+')$','i')
const nullRE=new RegExp('^('+variable+')\\s+IS\\s+(NOT\\s+)?NULL$','i')
const inRE=new RegExp('^('+variable+')\\s+(NOT\\s+)?IN\\s*\\(\\s*('+constant+'(?:\\s*,\\s*'+constant+')*)\\s*\\)$','i')
const boolRE=new RegExp('^(NOT\\s+)?('+field+')$','i')
function fieldRef(text) {
 const m=refRE.exec(text)
 if(!m||bad.test(text))return
 const code=m[1]
 const parts=code.split('.')
 if(parts.some(x=>reserved.test(x)))return
 return {code,cast:m[2],raw:text}
}
function literal(text){
 if(!constRE.test(text))return
 if(text.startsWith("'"))return {v:text.slice(1,-1),kind:'text'}
 if(/^(true|false)$/i.test(text))return {v:text.toLowerCase()==='true',kind:'boolean'}
 const n=Number(text)
 if(Math.abs(n)>1e12)return
 return {v:n,kind:'bigint'}
}
function atom(text){
 if(text.startsWith('(')&&text.endsWith(')'))text=text.slice(1,-1).trim()
 const cmp=cmpRE.exec(text), nil=nullRE.exec(text), inside=inRE.exec(text), bool=boolRE.exec(text)
 if(!cmp&&!nil&&!inside&&!bool)return
 const x=fieldRef(cmp?cmp[1]:nil?nil[1]:inside?inside[1]:bool[2])
 if(!x)return
 const literalY=cmp?literal(cmp[3]):undefined
 const y=cmp&&!literalY?fieldRef(cmp[3]):undefined
 if(cmp&&!literalY&&!y)return
 const list=inside?inside[3].split(',').map(s=>literal(s.trim())):null
 if(list&&(list.some(v=>!v)||new Set(list.map(v=>v.kind)).size!==1))return
 const rawType=(x.cast+(y?.cast||'')).toLowerCase()
 if(rawType&&!pg)return
 if(rawType&&(inside||literalY))return
 const kind=literalY?.kind||list?.[0].kind||(rawType.includes('uuid')?'uuid':rawType.includes('boolean')||bool?'boolean':rawType.includes('int')?'bigint':'text')
 if(kind==='boolean'&&!pg)return
 const pair=kind==='uuid'?['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222']:kind==='boolean'?[false,true]:kind==='bigint'?[1,2]:['codex-m338-a','codex-m338-b']
 if(nil)return {args:[x],kind,yes:[nil[2]?pair[0]:null],no:[nil[2]?null:pair[0]],render:([lhs])=>lhs+(nil[2]?' IS NOT NULL':' IS NULL')}
 if(bool)return {args:[x],kind,yes:[!bool[1]],no:[!!bool[1]],render:([lhs])=>(bool[1]?'NOT ':'')+lhs}
 if(inside){
  const first=list[0].v
  const other=kind==='bigint'?Math.min(...list.map(v=>v.v))-1:pair.find(a=>!list.some(v=>v.v===a))
  if(other===undefined)return
  return {args:[x],kind,yes:[inside[2]?other:first],no:[inside[2]?first:other],render:([lhs])=>lhs+(inside[2]?' NOT IN (':' IN (')+inside[3]+')'}
 }
 const op=cmp[2]
 const a=literalY?literalY.v:pair[0]
 const b=pair.find(x=>x!==a)
 let yes=[a],no=[b]
 if(op==='!='||op==='<>')[yes,no]=[no,yes]
 else if(op!=='='){
  if(kind!=='bigint'||x.cast||y?.cast)return
  const delta=op.includes('>')?1:-1
  yes=[a+(op.includes('=')?0:delta)]; no=[a+(op.includes('=')?-delta:0)]
 }
 if(y){yes.push(a);no.push(a)}
 return {args:y?[x,y]:[x],kind,yes,no,render:refs=>refs[0]+' '+op+' '+(y?refs[1]:cmp[3])}
}
function endOfPredicate(s) {
 // End only at a known host string boundary, top-level close parenthesis,
 // statement end, or following clause. Reject comments and OR expressions.
 let quote=false,level=0
 for(let i=0;i<s.length;i++){
  const c=s[i]
  if(c==="'"){quote=!quote;continue}
  if(quote)continue
  if(c==='('){level++;continue}
  if(c===')'){if(!level)return i;level--;continue}
  if(level)continue
  if(c==='"'||c===';')return i
  if(/\s/.test(c)&&/^\s+(?:ORDER\s+BY|GROUP\s+BY|LIMIT|OFFSET|RETURNING|THEN|FOR\s+(?:UPDATE|SHARE)|LEFT\s+JOIN|INNER\s+JOIN|JOIN|WHERE|ON\s+CONFLICT|UNION|HAVING)\b/i.test(s.slice(i)))return i
 }
 return -1
}
function parse(kind,right) {
 const head=/^(WHERE|ON|WHEN|IF|ELSIF|HAVING)\s+/i.exec(right)
 if(!head)return
 const rest=right.slice(head[0].length), end=endOfPredicate(rest)
 if(end<0||end>1600)return
 const expression=rest.slice(0,end).trim()
 if(/--|\/\*|\*\/|\bOR\b/i.test(expression)||bad.test(expression))return
 const components=expression.split(/\s+AND\s+/i).map(x=>atom(x.trim()))
 if(components.length<2||components.some(x=>!x))return
 // Only independent inputs can be flipped one by one without contradicting
 // another conjunct. Clauses with dependencies remain outside this fixture.
 const keys=components.flatMap(c=>c.args.map(x=>x.code)).filter(k=>!['?','%s'].includes(k))
 if(new Set(keys).size!==keys.length)return
 const fieldNames=new Set(),cols=new Map()
 let p=0
 const pieces=components.map(c=>{
  const refs=c.args.map(x=>{
   const param=pg?'$'+(++p)+'::'+c.kind:'?'+(++p)
   if(/^[?$:%]/.test(x.code))return '('+param+')'+x.cast
   const [tab,col]=x.code.includes('.')?x.code.split('.'):['m338_input',x.code]
   if(!cols.has(tab))cols.set(tab,[])
   if(fieldNames.has(col)&&tab==='m338_input')return null
   fieldNames.add(col)
   cols.get(tab).push(param+' AS "'+col.toLowerCase()+'"')
   return x.raw
  })
  return refs.includes(null)?null:c.render(refs)
 })
 if(pieces.includes(null)||(cols.has('m338_input')&&cols.size>1))return
 const args=[...cols].map(([table,fields])=>'(SELECT '+fields.join(',')+') AS "'+table.toLowerCase()+'"')
 const guard=pieces.join(' AND ')
 let sql
 if(kind==='join_on'){
  if(args.length!==2)return
  sql='SELECT 1 AS checked FROM '+args.join(' JOIN ')+' ON '+guard
 } else {
  sql='SELECT 1 AS checked'+(args.length?' FROM '+args.join(' CROSS JOIN '):'')+' WHERE '+guard
 }
 let cases=[]
 for(let i=-1;i<components.length;i++)cases.push(components.flatMap((c,j)=>i===j?c.no:c.yes))
 return {sql,cases}
}
const sources=new Map()
function read(file,line,col,kind) {
 if(!sources.has(file))sources.set(file,readFileSync(resolve(root,file)).toString().split('\n'))
 const bytes=sources.get(file)
 const right=(Buffer.from(bytes[line-1]).subarray(col-1).toString()+'\n'+bytes.slice(line,line+23).join('\n')).slice(0,2000).replace(/\\\r?\n/g,' ')
 return parse(kind,right)
}
async function check(spec,anchor){
 for(const [index,values] of spec.cases.entries()){
  let rows
  if(pg)rows=(await db.query(spec.sql,values)).rows
  else rows=db.prepare(spec.sql).all(Object.fromEntries(values.map((v,i)=>['?'+(i+1),v])))
  assert.equal(rows.length,index===0?1:0,anchor+' variation '+index)
 }
 return spec.cases.length
}
for(const [file,points] of Object.entries(selected)){
 test('Conjunctions '+file,async()=>{
  const results=[]
  for(const [line,col,kind] of points){
   const spec=read(file,line,col,kind)
   assert.ok(spec,'Clause changed: '+file+':'+line)
   const result=await check(spec,file+':'+line+':'+col)
   results.push([line,col,kind,result])
  }
  console.log('M338_SQL_AND '+JSON.stringify([file,results]))
 })
}
