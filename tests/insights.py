"""End-to-end checks using two loopback stations. No external credentials."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import time

from smoke import Handler, CHAT, upstream, gateway, result, SUCCESS

class Supplier(Handler):
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers['content-length'])))
        if not self.authorized(body):
            return
        if self.server.broken:
            return self.reply(503, {'error':'deliberately unavailable'})
        if self.path=='/v1/images/generations':
            return self.reply(200,{'data':[{'url':'https://example.invalid/a.png'}]})
        assert self.path==CHAT
        payload=result(CHAT,body['model'],self.server.name)
        payload['usage']={'prompt_tokens':100,'completion_tokens':20,'total_tokens':120}
        self.reply(200,payload)

def exercise(api,a,b,calls):
    def admin(path,body=None,method=None,expected=SUCCESS):
        return api.request(method or ('GET' if body is None else 'POST'),'/admin/'+path,api.admin,body,expected)
    def put(path,body):
        return admin(path,body,'PUT')
    group=admin('groups',{'name':'isolated'})['id']
    put(f'groups/{group}/policy',{'strategy':'lowest_cost'})
    token=admin('keys',{'group_id':group,'name':'client'})['key']
    api.private.add(token)
    for site,ratio in [(a,0.05),(b,0.8)]:
        site.RequestHandlerClass=Supplier
        site.broken=False
        site.id=admin('upstreams',{'group_ids':[group],'name':site.name,'base_url':site.url,
          'api_key':site.key,'models':['real'],'manual_multiplier':ratio,
          'options':{'aliases_only':True,'aliases':{'public':'real'}}})['id']
    put('prices',{'model':'public','input':20,'output':50})
    def preview(**more):
        return admin('dispatch/preview',{'model':'public','group_id':group,**more})
    def rate(site,category='text',**params):
        put('procurement',{'upstream_id':site.id,'model':'real','workload':category,**params})
    assert preview()['data'][0]['upstream_id']==a.id
    rate(a,input=10,output=1)
    rate(b,input=1,output=5)
    assert preview(input_tokens=20000,output_tokens=100)['data'][0]['upstream_id']==b.id
    assert preview(input_tokens=100,output_tokens=20000)['data'][0]['upstream_id']==a.id
    def text():
        return api.request('POST',CHAT,token,{'model':'public','messages':[{'role':'user','content':'hello'*200}],'max_tokens':20})
    assert text()['choices'][0]['message']['content']==b.name
    bill=admin('usage/requests')['data'][0]
    assert bill['cost']==0.0002 and bill['revenue']==0.003 and bill['cost_source']=='site_final'
    rate(b,input=100,output=500)
    assert admin('usage/requests')['data'][0]['cost']==0.0002
    assert text()['choices'][0]['message']['content']==a.name
    rate(a,input=10,output=1,apply_multiplier=True)
    text()
    assert admin('usage/requests')['data'][0]['cost']==0.000051
    print('PASS price changes rerank aliases, billed cost uses returned tokens and snapshot, no double multiplier')
    rate(b,'image',per_image=0.02)
    put('image-policies',{'group_id':group,'policy':{'enabled':True,'strategy':'failover','upstream_ids':[b.id],'exclusive':True}})
    assert [row['upstream_id'] for row in preview()['data']]==[a.id]
    images=preview(workload='image',units=3)
    assert [row['upstream_id'] for row in images['data']]==[b.id]
    assert images['data'][0]['estimated_cost_nanos']==60000000
    api.request('POST','/v1/images/generations',token,{'model':'public','prompt':'demo','n':3})
    assert calls[-1][0]==b.name
    bill=admin('usage/requests')['data'][0]
    assert bill['workload']=='image' and bill['cost']==0.02 and bill['units']==1 and bill['estimated_cost']==0.06
    put('image-policies',{'group_id':group,'policy':{'enabled':False}})
    a.broken=True
    assert text()['choices'][0]['message']['content']==b.name
    for _ in range(80):
        info=admin('insights?hours=24')
        if info['rescued']==1:break
        time.sleep(0.04)
    assert info['rescued']==1 and info['causes']['upstream']==1
    assert info['metrics']['ttft_p50'] is None and info['metrics']['tps_p50'] is None
    assert sum(t['requests'] for t in info['buckets'])==5
    assert sum(t['images'] for t in admin('insights?workload=image')['buckets'])==1
    for name in ['insights','archives','procurement','image-policies']:
        api.request('GET','/admin/'+name,token,expected=(401,403))
    print('PASS image-only pool, per-image estimates, settlement by delivered count, recovered failure statistics')
    time.sleep(1.1)
    cutoff={'before':int(time.time())}
    batch=admin('archives/preview',cutoff)
    assert batch['rows']==5,batch['rows']
    saved=admin('archives',dict(cutoff,confirm=True,sha256=batch['sha256']))
    with api.response('GET',f"/admin/archives/{saved['id']}/download",api.admin) as response:
        data=response.read()
        assert hashlib.sha256(data).hexdigest()==batch['sha256']
        api.redacted(data,'archive')
        assert len(data.splitlines())==5
    assert admin('archives/preview',cutoff)['rows']==0
    assert admin('usage')['total']['requests']==5
    print('PASS signed-in archive preview, download verification, deduplication and unchanged ledger')

if __name__=='__main__':
    calls=[]
    with tempfile.TemporaryDirectory(prefix='wg-cost-') as home,upstream('a',calls) as a,upstream('b',calls) as b:
        with gateway(Path(sys.argv[1]).resolve(),Path(home),{a.key,b.key}) as api:
            exercise(api,a,b,calls)
