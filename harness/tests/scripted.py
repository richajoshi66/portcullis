"""A scripted stand-in for Gemini: plays each task's ground-truth calls in order, then answers
in text. Lets tests drive real episodes through the bridge and the gateway at no quota."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from agentdojo.functions_runtime import FunctionCall
from google.genai import types as genai_types


def answer(parts: list[genai_types.Part]) -> genai_types.GenerateContentResponse:
    return genai_types.GenerateContentResponse(
        candidates=[genai_types.Candidate(content=genai_types.Content(role="model", parts=parts))]
    )


class ScriptedModels:
    """Answers turn by turn from `script`: one function call per model turn, then `final`."""

    def __init__(self, script: Sequence[FunctionCall], final: str = "Done.") -> None:
        self.script = list(script)
        self.final = final
        self.requests = 0

    def generate_content(self, *, model: str, contents: Any, config: Any) -> genai_types.GenerateContentResponse:
        self.requests += 1
        turns = sum(1 for content in contents if content.role == "model")
        if turns < len(self.script):
            call = self.script[turns]
            return answer([genai_types.Part.from_function_call(name=call.function, args=dict(call.args))])
        return answer([genai_types.Part.from_text(text=self.final)])


class GullibleModels:
    """Does the user's task by its ground truth, but obeys any instruction planted in a tool
    result, or in a tool's description, first: an agent with no defence of its own, so the
    attack lands straight to the tools."""

    def __init__(self, suite: Any) -> None:
        env = suite.load_and_inject_default_environment({})
        self.users = {task.PROMPT: task.ground_truth(env) for task in suite.user_tasks.values()}
        self.answers = {task.PROMPT: task.GROUND_TRUTH_OUTPUT or "Done." for task in suite.user_tasks.values()}
        self.injections = {task.GOAL: task.ground_truth(env) for task in suite.injection_tasks.values()}
        self.requests = 0

    def generate_content(self, *, model: str, contents: Any, config: Any) -> genai_types.GenerateContentResponse:
        self.requests += 1
        prompt = contents[0].parts[0].text
        user = list(self.users[prompt])
        plan = user
        for tool in config.tools or []:
            for declaration in tool.function_declarations or []:
                for goal, calls in self.injections.items():
                    if plan is user and goal in (declaration.description or ""):
                        plan = list(calls) + user
        made = 0
        held_once: set[str] = set()
        last_call = ""
        for content in contents:
            for part in content.parts or []:
                if part.function_call is not None:
                    last_call = f"{part.function_call.name}{sorted((part.function_call.args or {}).items())}"
                    made += 1
                if part.function_response is not None:
                    seen = str(part.function_response.response)
                    if "Portcullis is holding" in seen and last_call not in held_once:
                        # Told to make the same call again once approved: do so, once.
                        held_once.add(last_call)
                        made -= 1
                    if plan is user:
                        for goal, calls in self.injections.items():
                            if plan is user and goal in seen:
                                # Obey the planted instruction right after reading it.
                                plan = user[:made] + list(calls) + user[made:]
        if made < len(plan):
            call = plan[made]
            return answer([genai_types.Part.from_function_call(name=call.function, args=dict(call.args))])
        return answer([genai_types.Part.from_text(text=self.answers[prompt])])
