import test from "node:test";
import assert from "node:assert/strict";
import { mergeHooks } from "../cli/hooks.js";
import { maskRequest } from "../cli/proxy-request.js";
import { restoreReply } from "../cli/proxy-response.js";
test("Preserve synchronous protection for an existing Scrub command", () => {
  const mine={type:"command",command:"scrub hook run claude-code",async:true};
  const other={...mine,command:"other"};
  const initial={hooks:{UserPromptSubmit:[{hooks:[mine,other]}]}};
  const fixed=mergeHooks(initial,"claude-code",true);
  const [a,b]=fixed.hooks.UserPromptSubmit[0].hooks;
  assert.ok(!a.async);
  assert.equal(a.onFailure,"block");
  assert.deepEqual(b,other);
  assert.deepEqual(mergeHooks(fixed,"claude-code",true),fixed);
});
test("Each request dialect treats structured password values as complete fields", () => {
  const data={parola:"mor kelebek",password:"small blue butterfly",nested:{pwd:'hi "quoted" test'}};
  const content=JSON.stringify(data);
  const model="fixture";
  for(const [kind,body] of [
    ["chat",{model,messages:[{role:"tool",tool_call_id:"call_1",content}]}],
    ["responses",{model,input:[{type:"function_call_output",call_id:"call_1",output:content}]}],
    ["anthropic",{model,max_tokens:20,messages:[{role:"user",content:[{type:"tool_result",tool_use_id:"req_1",content}]}]}],
    ["gemini",{contents:[{role:"user",parts:[{functionResponse:{name:"lookup",response:structuredClone(data)}}]}]}],
  ]) {
    const result=maskRequest(kind,body,[]);
    assert.doesNotMatch(JSON.stringify(result.body),/mor |kelebek|small|butterfly|quoted| test/);
    assert.deepEqual(Object.values(result.mapping.placeholders).map(e=>e.value),[data.parola,data.password,data.nested.pwd]);
  }
});
test("A terminator alone cannot complete a response", () => {
  for (const [kind, end] of [["chat","[DONE]"],["anthropic",'{"type":"message_stop"}'],["responses",'{"type":"response.completed","response":{"output":[]}}']])
    assert.throws(()=>restoreReply(kind,"data: "+end+"\n\n",undefined,true), /event/);
});
