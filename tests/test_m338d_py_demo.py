"""Construction de démos et attentes de résultat avec transport uniquement en mémoire."""
from contextlib import nullcontext
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from tools.make import demo

ipc = __import__(demo.UnleashCli.__module__, fromlist=["UnleashCli"])


def client():
    obj = demo.UnleashCli(Path("unavailable"), Path("unused"))
    obj.run_json = Mock(side_effect=AssertionError("aucun transport réel"))
    obj.query = Mock()
    obj.command = Mock()
    return obj


def launch(cli, **options):
    return cli.create_validate_publish_run_workflow("p", "m", {"revision": 1},
                                                    demo.build_workflow_for_level("simple", "original")[1], **options)


@pytest.mark.parametrize("level,size,cap", [
    (" SIMPLE ", 3, 10), ("intermediate", 3, 16), ("complete", 4, 24), ("complex", 7, 36),
])
def test_workflow_structure(level, size, cap):
    key, doc = demo.build_workflow_for_level(level, workflow_id="request")
    assert key == doc["workflow_id"] == "request"
    assert doc["schema_version"] == "unleash.workflow.v1.2"
    assert len(doc["body"]["steps"]) == size and doc["budget"]["max_step_activations"] == cap
    assert doc["completion"]["success_when"] == {"op": "eq", "path": "/results/seq_root/status", "value": "succeeded"}
    assert doc["budget"]["max_llm_calls"] == 0
    assert len({step["id"] for step in doc["body"]["steps"]}) == size


def test_bad_level_stops_before_creating_a_project(monkeypatch, capsys):
    session = Mock()
    monkeypatch.setattr(demo, "DaemonSession", session)
    assert demo.run_demo("inconnu", False) == 2
    assert "Niveau inconnu" in capsys.readouterr().err and not session.called


def test_complete_demo_provides_the_lots_consumed_by_the_loop(monkeypatch):
    cli = client()
    cli.create_project = Mock(return_value="p")
    cli.assign_mission = Mock(return_value=("m", {"revision": 1}))
    cli.query.side_effect = [
        {"status": "valid", "normalized_digest": "v1"},
        {"state": "succeeded", "for_each_cursors": [{"item_count": 3, "next_index": 3}]},
    ]
    monkeypatch.setattr(demo, "DaemonSession", lambda: nullcontext(cli))
    assert demo.run_demo("complete", False) == 0
    draft = json.loads(cli.command.call_args_list[0].args[3]["source"]["text"])
    loop, = [step for step in draft["body"]["steps"] if step["kind"] == "for_each"]
    assert loop["items"]["path"] == "/input/lots"
    request = cli.command.call_args_list[3].args[3]
    lots = request.get("inputs", {}).get("lots")
    assert isinstance(lots, list) and 1 <= len(lots) <= loop["max_items"], f"CreateRun inputs={request.get('inputs')}"


@pytest.mark.parametrize("terminal", ["succeeded", "failed", "cancelled", "stopped"])
def test_wait_stops_on_first_terminal_state(monkeypatch, terminal):
    cli = client()
    cli.query.side_effect = [{"valid": True, "normalized_digest": "digest"}, {"state": "running"}, {"state": terminal}]
    clock = Mock(side_effect=[0, .1, .2, .25])
    monkeypatch.setattr(ipc, "time", SimpleNamespace(monotonic=clock, sleep=Mock()))
    result = launch(cli, workflow_id="requested", inputs={"lots": [1, 2]})
    assert result["run"]["state"] == terminal and result["workflow_id"] == "requested"
    assert [c.args[0] for c in cli.command.call_args_list] == [
        "CreateWorkflowDraft", "ValidateWorkflowDraft", "PublishWorkflowVersion", "CreateRun", "StartRun"]
    calls = cli.command.call_args_list
    draft = json.loads(calls[0].args[3]["source"]["text"])
    assert draft["workflow_id"] == "requested" and calls[2].args[3]["validation_report_id"] == result["validation_report_id"]
    assert calls[3].args[3]["inputs"] == {"lots": [1, 2]} and calls[3].args[3]["source"]["digest"] == "digest"
    assert [c.args[2] for c in calls] == [0, 0, 1, 0, 1]
    assert calls[3].args[1] == calls[4].args[1] == result["run_id"]


def test_non_blocking_start_returns_identifiers_without_polling():
    cli = client()
    cli.query.return_value = {"status": "valid", "normalized_digest": "digest"}
    result = launch(cli, wait_terminal=False)
    assert result["run"] == {} and result["run_id"]
    assert cli.query.call_count == 1 and cli.command.call_count == 5


def test_rejected_draft_is_never_started():
    cli = client()
    cli.query.return_value = {"status": "invalid", "valid": False}
    with pytest.raises(RuntimeError, match="refusée"):
        launch(cli)
    assert cli.command.call_count == 2


@pytest.mark.parametrize("status,valid", [("invalid", True), ("valid", False)])
def test_contradictory_validation_evidence_blocks_publication(status, valid):
    cli = client()
    cli.query.return_value = {"status": status, "valid": valid, "normalized_digest": "v1"}
    with pytest.raises(RuntimeError):
        launch(cli, wait_terminal=False)
    assert cli.command.call_count == 2


def test_wait_terminal_timeout_cannot_look_like_a_nonblocking_start(monkeypatch):
    cli = client()
    cli.query.side_effect = [{"status": "valid", "normalized_digest": "v1"}, {"state": "running"}]
    monkeypatch.setattr(ipc, "time", SimpleNamespace(monotonic=Mock(side_effect=[0, .1, 2]), sleep=Mock()))
    try:
        result = launch(cli, wait_terminal=True, timeout_s=1)
    except TimeoutError:
        return
    assert result.get("timed_out") is True, result["run"]


def test_assign_mission_matches_receipt_and_event_fallback():
    cli = client()
    cli.command.return_value = {"result_ref": "mission-scope:same"}
    assert cli.assign_mission("p", "m", 7) == ("m", "same")
    assert all(v["revision"] == 7 for v in cli.command.call_args.args[3]["scopes"].values())
    assert not cli.query.called
    cli.command.return_value = {}
    cli.query.return_value = {"items": [{"payload": {"scope_ref": "same"}}]}
    assert cli.assign_mission("p", "m") == ("m", "same")
    cli.query.return_value = {"items": []}
    with pytest.raises(RuntimeError, match="introuvable"):
        cli.assign_mission("p", "m")


def test_query_and_command_forward_exact_inputs(monkeypatch):
    cli = demo.UnleashCli(Path("unavailable"), Path("unused"))
    seen = []
    def rpc(*args):
        path = Path(args[-1][1:])
        seen.append((args, json.loads(path.read_text()), path))
        return {"result": {"state": "running"}} if args[1] == "query" else {"receipt": {"revision": 8}}
    monkeypatch.setattr(cli, "run_json", rpc)
    assert cli.query("GetRun", {"name": "Été"}, "p") == {"state": "running"}
    assert cli.command("UpdateRun", "r", 7, {"state": "done"}, "p", wait=True) == {"revision": 8}
    assert seen[0][1] == {"name": "Été"} and seen[0][0][:5] == ("op", "query", "GetRun", "--project", "p")
    assert seen[1][0][3:10] == ("--aggregate", "r", "--expected-revision", "7", "--project", "p", "--wait")
    assert all(not path.exists() for _, _, path in seen)


def test_unrelated_json_line_is_not_the_ready_record(monkeypatch):
    stream = Mock()
    stream.readline.side_effect = [b'{"progress":50}\n', b'{"socket_path":"example","authority_generation":"a"}\n']
    proc = SimpleNamespace(stdout=stream, poll=Mock(return_value=None))
    monkeypatch.setattr(ipc, "time", SimpleNamespace(monotonic=Mock(side_effect=[0, .1, .2]), sleep=Mock()))
    actual = ipc._wait_ready_json(proc, timeout_s=1)
    assert actual == {"socket_path": "example", "authority_generation": "a"}, actual
