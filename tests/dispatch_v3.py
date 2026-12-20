"""Exercise grouping, rotation, dispatch and delegated access without live data."""
from pathlib import Path
import json
from http.client import HTTPConnection
import secrets
import sys
import tempfile
import time

from smoke import CHAT, Handler, gateway, upstream, models, result, SUCCESS

class Station(Handler):
    def do_GET(self):
        if self.path == '/api/status':
            assert not self.headers.get('Authorization')
            return self.reply(200, {'success':True,'data':{'system_name':'test','quota_per_unit':500000}})
        return super().do_GET()

    def do_POST(self):
        site=self.server
        body=json.loads(self.rfile.read(int(self.headers['content-length'])))
        auth=self.headers.get('Authorization')
        keyname='main' if auth=='Bearer '+site.key else 'extra' if auth=='Bearer '+site.extra else None
        assert keyname
        site.calls.append((site.name,self.path,keyname))
        if keyname in site.reject:
            return self.reply(site.reject[keyname],{'error':{'message':'mock failure'}})
        if site.name=='B' and site.require_header:
            assert self.headers.get('X-Team-Token')==site.require_header
        if body.get('stream'):
            self.send_response(200)
            self.send_header("Content-Type","text/event-stream")
            self.end_headers()
            return self.wfile.write(b'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
        self.reply(200,result(self.path,body['model'],site.name))

def exercise(api,a,b,calls):
    def admin(path,body=None,method=None,expected=SUCCESS,token=None):
        return api.request(method or ('POST' if body is not None else 'GET'),'/admin/'+path,token or api.admin,body,expected)
    def put(path,body):
        return admin(path,body,'PUT')
    def send(user=''):
        return api.request('POST',CHAT,token,{'model':'shared','messages':[{'role':'user','content':'turn'}],'user':user})
    def options(site,**kv):
        path=f'upstreams/{site.id}/options'
        old=admin(path)
        headers=kv.pop('headers',None)
        return put(path,{'revision':old['revision'],'base_url':site.url+'/v1','options':{**old['options'],**kv},'headers':headers})
    def policy(**kw):
        return put(f'groups/{group}/policy',{**default,'strategy':'lowest_cost',**kw})['policy']
    def clear(site):
        admin(f'groups/{group}/reset',{'upstream_id':site.id,'model':'shared'})
    group=admin('groups',{'name':'main'})['id']
    private=admin('groups',{'name':'private'})['id']
    default=admin('groups')['data'][0]['policy']
    token_row=admin('keys',{'name':'test-client','group_id':group})
    token=token_row['key']
    api.private.add(token)
    private_id=admin('keys',{'name':'private-client','group_id':private})['id']
    items=[]
    for site,ratio in [(a,.09),(b,.12)]:
        site.RequestHandlerClass=Station
        site.extra='local-'+secrets.token_hex(12)
        site.reject={}
        site.require_header=None
        api.private.add(site.extra)
        items.append({'name':site.name,'base_url':site.url,'api_key':site.key,'group_ids':[group],
                      'manual_multiplier':ratio,'enabled':True})
    assert admin('upstreams/detect',{'base_url':b.url})['billing_provider']=='newapi'
    preview=admin('upstreams/import',{'items':items,'preview':True})
    assert all(r['ok'] for r in preview['data']) and not admin('upstreams')['data']
    bad={**items[0],'name':'bad','base_url':'not-a-url'}
    results=admin('upstreams/import',{'items':items+[bad]})['data']
    assert [r['ok'] for r in results]==[True,True,False]
    a.id,b.id=[r['result']['id'] for r in results[:2]]
    calls.clear()
    policy()
    a.reject={'main':503}
    assert send()['id']=='test-B'
    assert [r[0] for r in calls]==['A','B']
    assert send()['id']=='test-B' and [r[0] for r in calls]==['A','B','B']
    preview=admin('dispatch/preview',{'group_id':group,'key_id':token_row['id'],'model':'shared'})
    assert preview['data'][0]['upstream_id']==b.id
    assert preview['data'][1]['reason']=='recent_failure'
    print('PASS batch validation and 503 downgrade before breaker threshold')
    a.reject={}
    clear(a)
    path=f'upstreams/{a.id}/credentials'
    extra=admin(path,{'base_url':a.url+'/v1','label':'secondary','api_key':a.extra})['id']
    assert len(admin(path)['data'])==2
    admin(f'upstreams/{a.id}',{'api_key':a.extra,'models':['shared']},'PATCH',expected=(409,))
    admin(path,{'base_url':b.url+'/v1','label':'other','api_key':a.extra},expected=(409,))
    calls.clear()
    for _ in range(4): send()
    assert sorted(x[2] for x in calls)==['extra','extra','main','main']
    path_b=f'upstreams/{b.id}/credentials'
    second_extra=admin(path_b,{'base_url':b.url+'/v1','label':'secondary','api_key':b.extra})['id']
    policy(strategy='priority')
    calls.clear()
    for _ in range(4):send()
    assert {(x[0],x[2]) for x in calls}=={('A','main'),('A','extra'),('B','main'),('B','extra')},calls
    admin(path_b+'/'+str(second_extra),method='DELETE')
    policy()
    admin(f'upstreams/{b.id}',{'enabled':False},'PATCH')
    clear(a)
    a.reject={'main':429}
    calls.clear()
    for _ in range(3): send()
    assert sum(x[2]=='main' for x in calls)==1 and calls[-1][2]=='extra'
    state=admin('routing?group_id='+str(group))['data']
    assert next(r for r in state if r['upstream_id']==a.id and r['model']=='shared')['available_credentials']==1
    admin(path+'/'+str(extra),{'enabled':False},'PATCH')
    api.request('POST',CHAT,token,{'model':'shared','messages':[]},expected=(503,))
    time.sleep(.1)
    assert any(r['kind']=='skipped' and 'cooling' in r['reason'] for r in admin('dispatch/logs')['data'])
    admin(path+'/'+str(extra),method='DELETE')
    clear(a)
    a.reject={}
    admin(f'upstreams/{b.id}',{'enabled':True},'PATCH')
    # After a single-key 401, adding a fresh key must restore the site
    # immediately without taking the rejected key out of cooldown.
    a.reject={'main':401}
    assert send()['id']=='test-B'
    fresh=admin(path,{'base_url':a.url+'/v1','label':'recovery','api_key':a.extra})['id']
    assert send()['id']=='test-A' and calls[-1][2]=='extra'
    admin(path+'/'+str(fresh),method='DELETE')
    clear(a)
    a.reject={}
    policy(strategy='priority',sticky_seconds=90)
    calls.clear()
    for _ in range(4):send('customer-1')
    assert len(set(x[0] for x in calls))==1
    for name in ['adaptive','weighted','stable_first','failover','inherit']:
        assert policy(strategy=name)['strategy']==name
        assert send()['id'] in ['test-A','test-B']
    put('dispatch/default',{'strategy':'failover'})
    b.require_header='mock-team-'+secrets.token_hex(8)
    api.private.add(b.require_header)
    options(b,weight=500,headers={'X-Team-Token':b.require_header},probe_stream=True)
    assert send()['id']=='test-B'
    assert admin(f'groups/{group}/probe',{'upstream_id':b.id,'model':'shared'})['ok']
    print('PASS independent credential fallback, sticky sessions, strategy switching, custom headers and SSE probe')
    options(a,aliases={'alias':'shared'},aliases_only=True,pattern='^shared$')
    assert 'alias' in models(api,token)
    a.models=['replacement','shared']
    assert admin(f'upstreams/{a.id}/sync',{})['models']==['shared']
    a.models=['excluded']
    admin(f'upstreams/{a.id}/sync',{},expected=(400,))
    assert 'alias' in models(api,token)
    project=admin('workspaces',{'name':'team','group_ids':[group]})['id']
    for role in ['operator','viewer']:
        member=admin('operators',{'name':role,'workspace_id':project,'role':role})
        auth=member['token']
        api.private.add(auth)
        assert admin('session',token=auth)['role']==role
        assert [r['id'] for r in admin('groups',token=auth)['data']]==[group]
        assert [r['id'] for r in admin('keys',token=auth)['data']]==[token_row['id']]
        for route in ['access','ops/accounts','usage','prices','performance',path]:
            admin(route,expected=(403,),token=auth)
        admin(f'keys/{private_id}',{'enabled':False},'PATCH',expected=(403,),token=auth)
        admin('keys/'+str(token_row['id']),{'enabled':True},'PATCH',expected=SUCCESS if role=='operator' else (403,),token=auth)
        admin('operators/'+str(member['id']),{'enabled':False},'PATCH')
        admin('groups',token=auth,expected=(401,))
    print('PASS regex model sync preserves catalog on empty results, scoped access and revocation')
    def playground(confirmed):
        headers={'Authorization':'Bearer '+api.admin, 'x-test-key-id':str(token_row['id']),
                 'Content-Type':'application/json'}
        if confirmed:
            headers['x-confirm-billing']='true'
        conn=HTTPConnection('127.0.0.1',api.port,timeout=5)
        try:
            conn.request('POST','/admin/playground/chat/completions',json.dumps({
                'model':'shared','messages':[{'role':'user','content':'playground'}]}),headers)
            res=conn.getresponse()
            body=res.read()
            api.redacted(body,'playground')
            return res.status
        finally:
            conn.close()
    n=len(calls)
    assert playground(False)==400 and len(calls)==n
    assert playground(True)==200 and len(calls)==n+1
    admin('playground/chat/completions',{'model':'shared'},expected=(401,),token=token)
    print('PASS explicit confirmation required for admin playground, downstream key never needed in cleartext')
    policy(strategy='priority',probe_enabled=True,probe_all_models=True,probe_interval_minutes=1)
    deadline=time.monotonic()+14
    def history():
        return {r['model'] for r in admin('routing')['events'] if r['upstream_id']==b.id and r['kind']=='probe'}
    while 'B-only' not in history() and time.monotonic()<deadline:
        time.sleep(0.1)
    assert 'B-only' in history()
    policy()
    print('PASS optional all-model checks, respecting the recently checked default model')

if __name__=='__main__':
    calls=[]
    with tempfile.TemporaryDirectory(prefix='wg-dispatch-') as home,upstream('A',calls) as a,upstream('B',calls) as b:
        with gateway(Path(sys.argv[1]).resolve(),Path(home),{a.key,b.key}) as api:
            exercise(api,a,b,calls)
