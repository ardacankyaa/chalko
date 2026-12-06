"""Offline permissions/protocol contracts; never imports or calls a model SDK."""
import asyncio
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types as python_types
import unittest
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from file_scope import FileScope
import bridge

class Object:
    def __init__(self, **kwargs): self.__dict__.update(kwargs)
class FakeResponse:
    stop_reason="UNSPECIFIED"
    usage_metadata=None
    async def text(self): return '{"findings":[],"reviewedFiles":["app.py"]}'
class FakeAgent:
    config=None
    response_factory=FakeResponse
    def __init__(self,config): FakeAgent.config=config; self.conversation_id=config.conversation_id
    async def __aenter__(self): return self
    async def __aexit__(self,*args): return False
    async def chat(self,prompt): return type(self).response_factory()
def sdk():
    names=['CapabilitiesConfig','RetryConfig','ModelAPIRetryConfig','ModelOutputRetryConfig','BudgetConfig','ModelTarget','GeminiAPIEndpoint','GeminiModelOptions']
    values={name:Object for name in names}
    values.update(BudgetScope=Object(FORWARD_LOOKING='FORWARD_LOOKING'),SessionContinuationMode=Object(RESUME='resume',CREATE_ONLY='create_only'),
      ModelType=Object(TEXT='text'),ThinkingLevel=lambda x:x,StopReason=Object(UNSPECIFIED='UNSPECIFIED',QUOTA_EXHAUSTED='QUOTA_EXHAUSTED'),
      AntigravityExecutionError=RuntimeError)
    return FakeAgent,Object,Object(**values),Object(deny=lambda x:('deny',x),allow=lambda x:('allow',x))
class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)
        (self.root/'app.py').write_text('answer = 42\n',encoding='utf8')
        (self.root/'check.py').write_text('assert answer == 43\n',encoding='utf8')
        FakeAgent.response_factory=FakeResponse
    def tearDown(self): self.temp.cleanup()
    def request(self,**kwargs): return dict(root=str(self.root),files=['app.py','check.py'],prompt='Inspect both files',**kwargs)
    def execute(self,request):
        output=io.StringIO()
        with contextlib.redirect_stdout(output): asyncio.run(bridge.execute(request,sdk()))
        return [json.loads(x) for x in output.getvalue().splitlines()]
    def test_readonly_cannot_write(self):
        scope=FileScope(str(self.root),['app.py'])
        with self.assertRaises(PermissionError): scope.write('app.py',hashlib.sha256((self.root/'app.py').read_bytes()).hexdigest(),'wrong')
    def test_scope_denies_traversal_private_names_and_unassigned(self):
        scope=FileScope(str(self.root),['app.py'])
        for name in ['../app.py','/app.py','C:/app.py','.git/config','.chalko/task.json','.vyrun/task.json','.env.local','sub/../../app.py','sub\\app.py','check.py']:
            with self.assertRaises((ValueError,PermissionError)): scope.read(name)
    def test_assigned_state_directories_stay_private(self):
        for name in ['.chalko/task.json','.vyrun/task.json','.revunio/task.json','.harness/run.json']:
            (self.root/name).parent.mkdir(exist_ok=True); (self.root/name).write_text('{}')
            with self.assertRaises(PermissionError): FileScope(str(self.root),[name]).read(name)
    def test_read_ranges_no_silent_truncation(self):
        scope=FileScope(str(self.root),['app.py'])
        result=scope.read('app.py',1,1)
        self.assertEqual(result['content'].replace('\r\n','\n'),'answer = 42\n');self.assertEqual(result['total_lines'],1)
        with self.assertRaises(ValueError): scope.read('app.py',1,1000)
    def test_write_requires_matching_hash_and_permitted_path(self):
        scope=FileScope(str(self.root),['app.py','check.py'],['app.py'])
        read=scope.read('app.py')
        with self.assertRaises(ValueError): scope.write('app.py','0'*64,'new')
        scope.write('app.py',read['sha256'],'answer = 43\n')
        self.assertEqual((self.root/'app.py').read_text(),'answer = 43\n')
        with self.assertRaises(PermissionError): scope.write('check.py','0'*64,'')
    def test_linked_sources_denied(self):
        os.link(self.root/'app.py',self.root/'linked.py')
        with self.assertRaises(PermissionError): FileScope(str(self.root),['linked.py']).read('linked.py')
    def test_config_has_only_host_tools_no_inherited_external_tools(self):
        events=self.execute(self.request())
        config=FakeAgent.config
        self.assertEqual(config.capabilities.enabled_tools,[])
        self.assertFalse(config.capabilities.enable_subagents)
        for name in ['hooks','triggers','mcp_servers','subagents','skills_paths','inline_skills']:self.assertEqual(getattr(config,name),[])
        self.assertEqual([f.__name__ for f in config.tools],['read_file'])
        self.assertEqual(config.retry_config.api_retry.max_retries,0)
        self.assertEqual(config.retry_config.model_output_retry.max_retries,0)
        self.assertEqual(config.workspaces,[str(self.root)])
        self.assertEqual(config.session_continuation_mode,'create_only')
        self.assertEqual(events[-1]['status'],'completed')
    def test_resume_uses_exact_id_and_resume_only(self):
        sid='12345678-1234-4234-8234-123456789abc'
        events=self.execute(self.request(sessionId=sid,readOnly=False,writableFiles=['app.py']))
        self.assertEqual(FakeAgent.config.session_continuation_mode,'resume')
        self.assertEqual(FakeAgent.config.conversation_id,sid)
        self.assertEqual(events[0]['sessionId'],sid)
        self.assertEqual([f.__name__ for f in FakeAgent.config.tools],['read_file','write_file'])
    def test_typed_quota_is_not_completion(self):
        class QuotaResponse(FakeResponse):stop_reason='QUOTA_EXHAUSTED'
        FakeAgent.response_factory=QuotaResponse
        result=self.execute(self.request())[-1]
        self.assertEqual(result['status'],'quota');self.assertEqual(result['reason'],'rate_limit')
        self.assertNotIn('notBefore',result)
    def test_sdk_usage_counts_reasoning_once_and_cache_as_subset(self):
        raw=Object(model_dump=lambda:dict(prompt_token_count=100,candidates_token_count=10,thoughts_token_count=20,cached_content_token_count=80,total_token_count=130))
        usage=bridge.sdk_usage(raw)
        self.assertEqual(usage['input_tokens'],100);self.assertEqual(usage['output_tokens'],30)
        self.assertEqual(usage['scope'],'turn');self.assertEqual(usage['reasoning_output_tokens'],20)
    def test_unknown_usage_never_becomes_zero(self): self.assertIsNone(bridge.sdk_usage(None))
    def test_requested_effort_not_silently_ignored(self):
        with self.assertRaises(ValueError): self.execute(self.request(effort='high'))
        self.execute(self.request(model='gemini-test',effort='high'))
        self.assertEqual(FakeAgent.config.model.endpoint.options.thinking_level,'high')
if __name__=='__main__': unittest.main()
