import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class ClaudeT3LauncherTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='claude-t3-test-')
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.fake_cli = self.root / 'fake-claude'
        self.fake_cli.write_text(
            '#!/usr/bin/env python3\n'
            'import json, os, sys\n'
            'print(json.dumps({"args": sys.argv[1:], '
            '"context": os.environ.get("CLAUDE_CODE_MAX_CONTEXT_TOKENS")}))\n'
        )
        self.fake_cli.chmod(0o755)
        self.launcher = Path(os.environ.get(
            'CLAUDE_T3_TEST_LAUNCHER', Path(__file__).with_name('claude-t3')))
        self.environment = dict(os.environ, CLAUDE_T3_REAL=str(self.fake_cli),
                                XDG_STATE_HOME=str(self.root / 'state'))
        catalog = self.root / 'catalog.json'
        catalog.write_text(json.dumps({'data': [
            {'id': 'deepseek-v4.1-flash-free', 'limit': {'context': 200000}},
            {'id': 'muse-ember-1.1-free', 'limit': {'context': 1048576}},
            {'id': 'nemotron-3.5-lightning-free', 'limit': {'context': 262144}},
        ]}))
        self.environment.update(
            OPENCODE_CC_CATALOG_CACHE=str(catalog),
            OPENCODE_CC_CATALOG_URL='http://127.0.0.1:9/unreachable',
        )
        for name in ('CLAUDE_T3_LOCAL_PROMPT', 'CLAUDE_T3_LOCAL_CONTEXT',
                     'CLAUDE_T3_LOCAL_TOOLS', 'ANTHROPIC_MODEL',
                     'CLAUDE_CODE_MAX_CONTEXT_TOKENS'):
            self.environment.pop(name, None)

    def launch(self, *arguments, success=True):
        result = subprocess.run([str(self.launcher), *arguments],
                                env=self.environment, text=True, capture_output=True)
        if not success:
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, '')
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def appended(self, result):
        arguments = result['args']
        self.assertEqual(arguments.count('--append-system-prompt'), 1)
        prompt = arguments[arguments.index('--append-system-prompt') + 1]
        self.assertIn('visible assistant text before calling another unrelated tool', prompt)
        return prompt

    def test_remote_arguments_and_literal_content_survive(self):
        literal = 'spaces\n$(touch SHOULD_NOT_EXIST) `echo injected` $HOME'
        expect = {'oc/deepseek-v4.1-flash-free': '200000',
                  'cx/gpt-6-luna': '500000',
                  'ag/gemini': None}
        for model, context in expect.items():
            with self.subTest(model=model):
                result = self.launch('--model', model, '--tools', 'Bash,Read',
                                     '--effort', 'high', '--', literal)
                self.assertEqual(result['args'][:7],
                                 ['--model', model, '--tools', 'Bash,Read',
                                  '--effort', 'high',
                                  '--append-system-prompt'])
                self.assertEqual(result['args'][-2:], ['--', literal])
                self.assertEqual(result['context'], context)
                self.appended(result)

    def test_catalogue_overrides_t3_inherited_context(self):
        self.environment['CLAUDE_CODE_MAX_CONTEXT_TOKENS'] = '200000'
        result = self.launch('--model', 'oc/muse-ember-1.1-free', '--', 'go')
        self.assertEqual(result['context'], '1048576')

    def test_uncaptured_catalogue_model_uses_its_own_window(self):
        result = self.launch('--model', 'oc/nemotron-3.5-lightning-free', '--', 'go')
        self.assertEqual(result['context'], '262144')

    def test_positional_flag_text_is_unchanged(self):
        result = self.launch('--model', 'oc/deepseek-v4.1-flash-free',
                             '--', '--append-system-prompt')
        self.assertEqual(result['args'][-2:], ['--', '--append-system-prompt'])
        self.assertIn('live steering instructions', result['args'][3])

    def test_existing_prompt_is_preserved(self):
        for arguments in (['--append-system-prompt', 'Original\ntext'],
                          ['--append-system-prompt=Original\ntext']):
            with self.subTest(arguments=arguments):
                result = self.launch('--model=oc/deepseek-v4.1-flash-free', *arguments)
                self.assertTrue(self.appended(result).startswith('Original\ntext\n\n'))

    def test_prompt_file_is_preserved(self):
        prompt_file = self.root / 'prompt with spaces.md'
        prompt_file.write_text('File prompt $(echo literal)\nSecond line\n')
        for arguments in (['--append-system-prompt-file', str(prompt_file)],
                          [f'--append-system-prompt-file={prompt_file}']):
            with self.subTest(arguments=arguments):
                result = self.launch('--model', 'oc/deepseek-v4.1-flash-free', *arguments)
                self.assertTrue(self.appended(result).startswith('File prompt $(echo literal)\nSecond line\n\n'))

    def test_invalid_prompt_arguments_fail_before_launch(self):
        self.launch('--append-system-prompt', success=False)
        self.launch('--append-system-prompt-file', success=False)
        self.launch('--append-system-prompt-file', str(self.root / 'missing'), success=False)

    def test_local_defaults_and_steering_are_both_present(self):
        result = self.launch('--model', 'local/lfm3-omni-2b', '--tools', 'All',
                             '--effort', 'high')
        arguments = result['args']
        self.assertEqual(arguments[arguments.index('--tools') + 1], 'Bash,Read,Write,Edit')
        self.assertEqual(arguments[arguments.index('--effort') + 1], 'low')
        self.assertIn('--system-prompt', arguments)
        self.assertIn(result['context'], ('16384', '32768'))
        self.appended(result)

    def test_explicit_local_prompt_survives(self):
        result = self.launch('--model=local/lfm3-omni-2b', '--system-prompt', 'Custom local prompt')
        arguments = result['args']
        self.assertEqual(arguments[arguments.index('--system-prompt') + 1], 'Custom local prompt')
        self.appended(result)


if __name__ == '__main__':
    unittest.main()
