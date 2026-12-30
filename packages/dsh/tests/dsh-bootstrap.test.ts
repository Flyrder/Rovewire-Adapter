import assert from 'node:assert/strict';
import { test } from 'node:test';

const { kernelProfile, nativeModelPatches } = await import(new URL('../../../scripts/bootstrap.mjs', import.meta.url).href);
function reader(desktop: object[] | undefined,web: object[]=[]) {
  return {
    PROFILE_PATCH_FILENAME:'cordis.patch.yml',
    resolveProfileDir:(name:string)=>name,
    loadOptionalPatches:(_:string,path:string)=>path.startsWith('desktop')?desktop:web,
  };
}

test('DSH reads routes and the default from one native profile without replaying other plugins',()=>{
  const route=(model:string)=>({id:'llm-pi-ai',name:'@deepseek-ai/dsh-llm-pi-ai',config:{
    providers:{example:{apiKeyEnv:'LOCAL_FIXTURE',models:[{id:model}]}}
  }});
  const selection={id:'agent-default-model',name:'@deepseek-ai/dsh-agent-default-model',
    config:{provider:'example',model:'flash-2',reasoningEffort:'low'}};
  const desktop=[
    {id:'other',name:'not-a-managed-plugin'},
    {...route('flash-2'),inject:['other']},
    {...selection,config:{...selection.config,unknown:'ignored'}},
  ];
  const before=structuredClone(desktop);
  assert.deepEqual(nativeModelPatches(reader(desktop,[route('flash')])),[route('flash-2'),selection]);
  assert.deepEqual(desktop,before);
  assert.deepEqual(nativeModelPatches(reader([],[route('flash')])),[]);
  assert.deepEqual(nativeModelPatches(reader([{...route('flash'),disabled:true}],[route('flash')])),[]);
  assert.deepEqual(nativeModelPatches(reader(undefined,[route('flash')])),[route('flash')]);
});

test('DSH never promotes disabled, replaced or malformed native plugin entries',()=>{
  assert.deepEqual(nativeModelPatches({}),[]);
  const id='llm-pi-ai';
  const config={providers:{example:{models:[]}}};
  for(const bad of [
    {id,config,disabled:true},
    {id,config,name:'different-package'},
    {id,config:{providers:[]}},
    {id:'agent-default-model',config:{provider:'example'}},
  ])assert.deepEqual(nativeModelPatches(reader([bad])),[]);
  assert.deepEqual(nativeModelPatches(reader([{id,config},{id,config,disabled:true}])),[]);
});

const legacy = { name: '@deepseek-ai/dsh', version: '0.2.2-rc.5', engines: { node: '>=24.9.0' } };
const candidates = ['0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-rc.1'].map(version =>
  ({ ...legacy, version, engines: { node: '^24.22.3 || >=26.13.1' } }));
const runtime = (node = '24.24.0') => ({ platform: 'win32', arch: 'x64', versions: { modules: '137', node } });

test('the managed DSH kernel accepts only reviewed versions, runtimes and native ABIs', () => {
  for (const node of ['24.17.0', '24.22.1', '24.24.0']) kernelProfile(legacy, runtime(node));
  for (const pkg of candidates) {
    kernelProfile(pkg, runtime());
    for (const node of ['24.17.0', '24.22.1', '24.22.3', '24.24.1', '26.13.1']) {
      assert.throws(() => kernelProfile(pkg, runtime(node)), /incompatible_kernel/);
    }
    for (const invalid of [
      { name: 'dsh' }, { version: '0.3.0-rc.3' }, { version: '0.4.0-alpha.2' },
      { version: '0.4.0-rc.2' }, { engines: legacy.engines }, { engines: undefined },
    ]) assert.throws(() => kernelProfile({ ...pkg, ...invalid }, runtime()), /incompatible_kernel/);
  }
  for (const pkg of [legacy, ...candidates]) {
    kernelProfile(pkg, { ...runtime(), arch: 'arm64' });
    for (const invalid of [
      { platform: 'linux' }, { arch: 'ia32' }, { versions: { node: '24.24.0', modules: '136' } },
    ]) assert.throws(() => kernelProfile(pkg, { ...runtime(), ...invalid }), /incompatible_kernel/);
  }
});

for (const pkg of candidates) test(`DSH ${pkg.version} selects the live model service independently of legacy DSH`, async () => {
  const required = ['workspaceRegistry', 'sessionQuery', 'sessionController'];
  const old = kernelProfile(legacy, runtime());
  const next = kernelProfile(pkg, runtime());
  assert.deepEqual(old.inject, required);
  assert.deepEqual(next.inject, [...required, 'modelController']);
  const sessionController = {
    modelCatalog() {
      assert.equal(this, sessionController);
      return { routableProviders: ['legacy'] };
    },
  };
  const modelController = {
    providers: [] as string[],
    catalog() {
      assert.equal(this, modelController);
      return { routableProviders: [...this.providers] };
    },
  };
  const ctx = { sessionController, modelController };
  assert.deepEqual(await old.catalog(ctx), { routableProviders: ['legacy'] });
  assert.deepEqual(await next.catalog(ctx), { routableProviders: [] });
  modelController.providers.push('configured');
  assert.deepEqual(await next.catalog(ctx), { routableProviders: ['configured'] });
  assert.throws(() => next.catalog({ sessionController }), TypeError);
});
