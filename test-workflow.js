const assert=require('node:assert/strict');
const {crc32}=require('node:zlib');
const {makeHarness}=require('./test-harness');
const text='正文讨论产业发展与长期研究，完整保留重要论据和具体案例。'.repeat(18);
const png=Buffer.from('89504e470d0a1a0a00000000','hex');

function tweet(id,handle,body,extra='') {
 return '<article data-testid="tweet"><div data-testid="User-Name"><a href="/'+handle+'"><span>'+handle+'作者</span></a></div>'+
   '<a href="/'+handle+'/status/'+id+'"><time datetime="2026-11-20T02:00:00Z">11月20日</time></a>'+
   '<div data-testid="tweetText">'+body+'</div>'+extra+'</article>';
}
let pass=0;
async function test(name,fn) {
 try {await fn();pass++;console.log('PASS '+name);}
 catch(e){console.error('FAIL '+name);throw e;}
}
function imageOK(details){assert.equal(details.responseType,'blob');details.onload({
 status:200,response:new Blob([png],{type:'image/png'}),responseHeaders:'content-type: image/png'
});}
async function capture(html,opts,fn){
 const h=makeHarness(html,opts);
 try {await h.api.clip(opts?.mode);const r=h.api.getLastClip();assert.ok(r,h.w.document.querySelector('#uclip-status').textContent);await fn(h,r);}
 finally{h.close();}
}
async function readZip(blob){
 const b=Buffer.from(await blob.arrayBuffer()), files=new Map();let offset=0;
 while(b.readUInt32LE(offset)===0x04034b50){
  assert.equal(b.readUInt16LE(offset+8),0);
  assert.equal(b.readUInt16LE(offset+6)&0x800,0x800);
  const length=b.readUInt32LE(offset+18),names=b.readUInt16LE(offset+26),extra=b.readUInt16LE(offset+28);
  const name=b.subarray(offset+30,offset+30+names).toString('utf8');
  const start=offset+30+names+extra, data=b.subarray(start,start+length);
  assert.equal(crc32(data),b.readUInt32LE(offset+14),'ZIP CRC mismatch');
  files.set(name,data);offset=start+length;
 }
 assert.equal(b.readUInt32LE(offset),0x02014b50);
 assert.equal(b.readUInt32LE(b.length-22),0x06054b50);
 assert.equal(b.readUInt16LE(b.length-12),files.size);
 assert.equal(b.readUInt32LE(b.length-6),offset);
 return files;
}
(async()=>{
 await test('正常域名命中，域名伪装和查询参数不会误命中',async()=>{
  const h=makeHarness('');
  try {
   assert.equal(h.api.findAdapter('https://xueqiu.com/1').name,'雪球');
   assert.equal(h.api.findAdapter('https://www.zhihu.com/a').name,'知乎');
   assert.equal(h.api.findAdapter('https://developer.mozilla.org/a').name,'MDN');
   assert.equal(h.api.findAdapter('https://xueqiu.com.evil.example/a'),null);
   assert.equal(h.api.findAdapter('https://example.com/?url=https://xueqiu.com/1'),null);
   assert.equal(h.api.findAdapter('not a url'),null);
  } finally{h.close();}
 });
 await test('超过600字的评论和推荐图被排除，正文图片保留',()=>capture(
  '<article><h1>研究正文</h1><p>'+text+'</p><img src="https://img.example/body.png">'+
  '<section class="comments"><p>长评论污染'+text.repeat(3)+'</p><img src="https://img.example/comment.png"></section>'+
  '<div class="related"><p>推荐污染'+text+'</p><img src="https://img.example/related.png"></div></article>',
  {cfg:{imageMode:'local'},gmRequest:imageOK},(h,r)=>{
   assert.ok(r.md.includes('正文讨论'));assert.ok(!r.md.includes('长评论污染'));
   assert.ok(!r.md.includes('推荐污染'));assert.equal(h.requests.length,1);
   assert.equal(h.requests[0].url,'https://img.example/body.png');
  }));
 await test('评论文章先出现且更长时仍选择正文',()=>capture(
  '<article class="CommentArea"><p>评论污染'+text.repeat(4)+'</p></article><article><p>'+text+'</p></article>',{},
  (h,r)=>{assert.ok(!r.md.includes('评论污染'));assert.ok(r.md.includes('正文讨论'));}));
 await test('正文范围外的无关图文和标签不会混入',()=>capture(
  '<aside><p>侧栏污染'+text+'</p><span class="tag">无关标签</span><img src="https://img.example/sidebar.png"></aside>'+
  '<main><div class="post-content"><p>'+text+'</p><span class="tag">正文标签</span></div>'+
  '<section class="recommend"><p>推荐污染'+text+'</p></section></main>',{},
  (h,r)=>{assert.ok(!r.md.includes('侧栏污染'));assert.ok(!r.md.includes('推荐污染'));assert.ok(!r.md.includes('无关标签'));assert.ok(r.meta.tags.includes('正文标签'));}));
 await test('正常引用和代码注释不被误删',()=>capture(
  '<article><p>'+text+'</p><blockquote>这段引用讨论评论机制，应完整保存。</blockquote>'+
  '<span class="code-comment">代码注释保留</span><section class="shareholder-analysis"><p>股东分析保留</p></section></article>',{},
  (h,r)=>{assert.ok(r.md.includes('评论机制'));assert.ok(r.md.includes('代码注释保留'));assert.ok(r.md.includes('股东分析保留'));}));
 await test('可用选中文字明确剪藏范围',async()=>{
  const h=makeHarness('<article><p>'+text+'</p><p id="chosen">选中段落只需要保留这一段，超过二十字即可明确剪藏范围。</p></article>');
  try{
   const range=h.w.document.createRange();range.selectNodeContents(h.w.document.querySelector('#chosen'));
   h.w.getSelection().addRange(range);await h.api.clip();
   const r=h.api.getLastClip();assert.equal(r.via,'selection');assert.ok(r.md.includes('选中段落'));
   assert.ok(!r.md.includes('正文讨论'));
  }finally{h.close();}
 });
 await test('懒加载地址被采用，原页面属性不受剪藏修改',()=>capture(
  '<article><p>'+text+'</p><img id="lazy" src="data:image/gif;base64,R0lGODlhAQABAAAA" data-src="https://img.example/full.png"></article>',
  {cfg:{imageMode:'local'},gmRequest:imageOK},(h,r)=>{
   assert.equal(h.requests[0].url,'https://img.example/full.png');
   assert.equal(h.w.document.querySelector('#lazy').getAttribute('data-src'),'https://img.example/full.png');
   assert.equal(r.assets.length,1);
  }));
 await test('本地图片 ZIP 保持路径与原始二进制，预览修改进入MD',()=>capture(
  '<article><p>'+text+'</p><img src="https://img.example/a.png" title="图标题"></article>',
  {cfg:{imageMode:'local',outputFormat:'both'},gmRequest:imageOK},async(h,r)=>{
   h.w.document.querySelector('#uclip-preview').value=r.md+'\n用户追加修改';
   await h.export();assert.equal(h.downloads.length,1);assert.ok(h.downloads[0].name.endsWith('.zip'));
   const files=await readZip(h.downloads[0].blob), asset=r.assets[0];
   assert.deepEqual(files.get(asset.path),png);
   const md=[...files].find(([n])=>n.endsWith('.md'))[1].toString();
   const html=[...files].find(([n])=>n.endsWith('.html'))[1].toString();
   assert.ok(md.includes('用户追加修改'));assert.ok(md.includes(encodeURI(asset.path)));
   assert.ok(html.includes(encodeURI(asset.path)));
  }));
 await test('base64 真正内联且保留图片标题，无需图片附件',()=>capture(
  '<article><p>'+text+'</p><img src="https://img.example/a.png" title="图标题"></article>',
  {cfg:{imageMode:'base64',outputFormat:'both'},gmRequest:imageOK},async(h,r)=>{
   assert.ok(r.md.includes('data:image/png;base64,'+png.toString('base64')));
   assert.ok(r.md.includes('"图标题"'));assert.ok(r.html.includes('data:image/png;base64,'));
   assert.equal(r.assets.length,0);assert.equal(r.imageSummary.localized,1);
   await h.export();assert.equal(h.downloads.length,2);
  }));
 await test('图片请求失败会重试、保留链接并显示明确提示',()=>capture(
  '<article><p>'+text+'</p><img src="https://img.example/fail.png"></article>',
  {cfg:{imageMode:'local'},gmRequest:d=>d.onerror()},(h,r)=>{
   assert.equal(h.requests.length,2);assert.ok(r.md.includes('https://img.example/fail.png'));
   assert.equal(r.meta.captureStatus,'needs-review');assert.equal(r.imageSummary.failed,1);
   assert.ok(h.w.document.querySelector('#uclip-status').textContent.includes('未能保存'));
  }));
 await test('返回HTML的伪图片不会当成图片保存',()=>capture(
  '<article><p>'+text+'</p><img src="https://img.example/login.png"></article>',
  {cfg:{imageMode:'local'},gmRequest:d=>d.onload({status:200,response:new Blob(['<html>login</html>'],{type:'text/html'}),responseHeaders:'content-type: text/html'})},
  (h,r)=>{assert.equal(r.assets.length,0);assert.equal(r.imageSummary.failed,1);}));
 await test('雪球仅HTML格式实际导出HTML并包含转发原文',()=>capture('',{
  url:'https://xueqiu.com/123456789/100',cfg:{outputFormat:'html'},
  snowman:[{id:100,article:'<p>'+text+'</p>',user:{id:'123456789',screen_name:'作者'},created_at:1767225720000,
   retweet_status:{id:99,article:'<p>转发原文保留。</p>',user:{id:'222222222'}}}]
 },async(h,r)=>{
  assert.ok(r.html);assert.ok(r.html.includes('转发原文保留'));
  assert.ok(r.html.includes('https://xueqiu.com/222222222/99'));
  await h.export();assert.equal(h.downloads.length,1);assert.ok(h.downloads[0].name.endsWith('.html'));
 }));
 await test('快捷键触发剪藏，增加Ctrl时不误触发',async()=>{
  const h=makeHarness('<article><p>'+text+'</p></article>');
  try{
   const event=new h.w.KeyboardEvent('keydown',{key:'s',altKey:true,shiftKey:true,cancelable:true});
   h.w.document.dispatchEvent(event);
   for(let i=0;i<100 && !h.api.getLastClip();i++) await new Promise(r=>setTimeout(r,1));
   const r=h.api.getLastClip();assert.ok(r);assert.ok(event.defaultPrevented);
   h.w.document.dispatchEvent(new h.w.KeyboardEvent('keydown',{key:'s',altKey:true,shiftKey:true,ctrlKey:true}));
   await new Promise(resolve=>setTimeout(resolve,2));assert.equal(h.api.getLastClip(),r);
  }finally{h.close();}
 });
 await test('HTML清除可执行属性和链接，快照限制脚本执行',()=>capture(
  '<article><p>'+text+'</p><img src="data:image/png;base64,AA==" onerror="alert(1)">'+
  '<a href="javascript:alert(2)">正常可读文字</a><iframe srcdoc="bad"></iframe></article>',
  {cfg:{outputFormat:'both'}},(h,r)=>{
   assert.ok(!r.html.includes('onerror'));assert.ok(!r.html.includes('javascript:'));
   assert.ok(!r.html.includes('srcdoc'));assert.ok(r.html.includes('Content-Security-Policy'));
   assert.ok(r.html.includes('正常可读文字'));
  }));
 await test('JSON-LD多个条目选择与标题对应的文章，不拼入推荐正文',()=>capture(
  '<h1>主文章</h1><script type="application/ld+json">'+JSON.stringify({'@graph':[
   {'@type':'Article',headline:'主文章',articleBody:text},
   {'@type':'Article',headline:'推荐文章',articleBody:'推荐污染'+text.repeat(3)}
  ]})+'</script>',{},(h,r)=>{assert.equal(r.via,'json-ld');assert.ok(!r.md.includes('推荐污染'));assert.equal(r.meta.title,'主文章');}));
 await test('无法识别正文时等待选择，整页剪藏须点击确认', async () => {
  const h = makeHarness('<p>不足以命中正文识别的普通内容，但仍有二十字以上可以保存。</p>',
   {cfg:{autoScroll:true}});
  try {
   let scrolls = 0;
   h.w.scrollBy = () => { scrolls++; };
   await h.menus.find(menu => menu.name.includes('剪藏本页')).callback();
   assert.equal(scrolls, 0);
   assert.equal(h.api.getLastClip(), null);
   assert.equal(h.w.document.querySelector('#scope-choice').hidden, false);
   await h.w.document.querySelector('#scope-action').onclick();
   const result = h.api.getLastClip();
   assert.equal(result.via, 'manual:page');
   assert.equal(result.meta.captureStatus, 'needs-review');
   assert.doesNotMatch(result.md, /导出 MD|请选择剪藏范围/);
  } finally { h.close(); }
 });
 await test('雪球时间线手动触发先选范围，确认后才请求，已有选区优先', async () => {
  let requests = 0;
  const h = makeHarness('<p id="selection">'+text+'</p>', {
   url:'https://xueqiu.com/123456789', cfg:{apiPaging:true, apiMaxPages:1, apiDelay:0},
   fetch:async () => {
    requests++;
    return {ok:true,json:async () => ({list:[{id:100,text:'明确选择多条收集后得到的正文。',user:{id:123456789}}]})};
   }
  });
  try {
   const trigger = h.menus.find(menu => menu.name.includes('剪藏本页')).callback;
   await trigger();
   assert.equal(requests, 0);
   assert.equal(h.api.getLastClip(), null);
   assert.match(h.w.document.querySelector('#scope-action').textContent, /收集多条/);
   const selection = h.w.getSelection();
   selection.selectAllChildren(h.w.document.querySelector('#selection'));
   await trigger();
   assert.equal(h.api.getLastClip().via, 'selection');
   assert.equal(requests, 0);
   selection.removeAllRanges();
   await trigger();
   await h.w.document.querySelector('#scope-action').onclick();
   assert.equal(requests, 1);
   assert.match(h.api.getLastClip().md, /明确选择多条收集后得到的正文/);
  } finally { h.close(); }
 });
 await test('嵌套列表和有序列表起始编号保留',async()=>{
  const h=makeHarness('');
  try{
   const md=h.api.html2md('<ul><li>父项<ul><li>子项</li></ul></li></ul><ol start="3"><li>第三项</li></ol>');
   assert.match(md,/- 父项\n(?:\n)?  - 子项/);assert.ok(md.includes('3. 第三项'));
  }finally{h.close();}
 });

 await test('长页滚动到达底部才停止，非滚动容器回退窗口',async()=>{
  const h=makeHarness('<div id="timeline"><article id="js_content"><p>'+text+'</p><img loading="lazy" src="https://example.com/a.png"></article></div>',
   {url:'https://mp.weixin.qq.com/s/test-article', cfg:{autoScroll:true,scrollDelay:0,scrollMaxSteps:80}});
  try{
   let top=0;const height=20000;
   Object.defineProperty(h.w.document.documentElement,'scrollHeight',{get:()=>height});
   Object.defineProperty(h.w,'innerHeight',{value:800});
   Object.defineProperty(h.w,'scrollY',{get:()=>top});
   h.w.scrollBy=(x,y)=>{top=Math.min(height-800,top+y);};
   h.api.ADAPTERS.unshift({name:'测试容器',hosts:['mp.weixin.qq.com'],content:['article'],scroll:{container:'#timeline'}});
   await h.api.clip();const r=h.api.getLastClip();assert.ok(r);assert.equal(top,height-800);
   assert.ok(!r.warnings.some(x=>x.includes('滚动达到上限')));
   top=0;h.api.cfg.scrollMaxSteps=2;await h.api.clip();
   assert.ok(h.api.getLastClip().warnings.some(x=>x.includes('滚动达到上限')));
  }finally{h.close();}
 });
 await test('接口翻页部分成功后失败仍保存内容并标注中断',()=>capture('',{
  url:'https://xueqiu.com/123456789',mode:'collection',cfg:{apiPaging:true,apiDelay:0,apiMaxPages:3},
  fetch:async path=>path.includes('page=1') ?
   {ok:true,json:async()=>({list:[{id:100,article:'<p>'+text+'</p>',user:{id:'123456789'}}]})} :
   {ok:false,status:429}
 },(h,r)=>{assert.ok(r.md.includes('正文讨论'));assert.ok(r.warnings.some(x=>x.includes('提前中断')));
   assert.equal(r.meta.captureStatus,'needs-review');assert.ok(r.md.includes('HTTP 429'));}));
 await test('接口达到页数上限明确标注并保留真实条目地址',()=>capture('',{
  url:'https://xueqiu.com/123456789',mode:'collection',cfg:{apiPaging:true,apiDelay:0,apiMaxPages:1},
  fetch:async()=>({ok:true,json:async()=>({list:[{id:100,article:'<p>'+text+'</p>',user:{id:'123456789'}}]})})
 },(h,r)=>{assert.ok(r.md.includes('https://xueqiu.com/123456789/100'));assert.ok(r.warnings.some(x=>x.includes('翻页上限')));}));

 await test('微信正文排除互动与推荐，保留作者、图注、音频和文末署名',()=>capture(
  '<h1 id="activity-name">微信目标标题</h1><a id="js_name">公众号名称</a><span id="js_author_name">撰稿作者</span>'+
  '<div id="js_content"><p>微信首段'+text+'</p><figure><img data-src="/body.png"><figcaption>正文图注</figcaption></figure>'+
  '<mpvoice name="采访录音" author="声音署名" src="/audio.mp3"></mpvoice><p>图片及本文署名</p>'+
  '<div id="js_read_area3">互动区污染</div><div class="wx_follow">关注污染</div><div id="js_recommend_area">推荐污染</div></div>',
  {url:'https://mp.weixin.qq.com/s/local-test'},(h,r)=>{
   assert.equal(r.meta.title,'微信目标标题');assert.equal(r.meta.author,'撰稿作者');
   assert.match(r.md,/正文图注/);assert.match(r.md,/采访录音 · 声音署名/);assert.match(r.md,/audio\.mp3/);
   assert.match(r.md,/图片及本文署名/);assert.doesNotMatch(r.md,/污染/);
   assert.match(h.w.document.querySelector('#preview-edges').textContent,/开头 · 微信首段/);
   assert.match(h.w.document.querySelector('#preview-edges').textContent,/结尾 · .*图片及本文署名/);
  }));
 await test('微博单帖按ID选全文，转发正文与主体分开，旁帖不进入结果',()=>capture(
  '<article mid="502"><div node-type="feed_list_content">相邻帖子污染</div></article>'+
  '<article mid="501"><span data-testid="weibo-author">发布者</span><div node-type="feed_list_content">折叠摘要污染</div>'+
  '<div node-type="feed_list_content_full">微博展开后完整正文</div>'+
  '<div node-type="feed_list_forwardContent"><div node-type="feed_list_content">转发正文</div></div></article>',
  {url:'https://weibo.com/detail/501'},(h,r)=>{
   assert.equal(r.meta.author,'发布者');assert.equal(r.meta.postId,'501');
   assert.match(r.md,/微博展开后完整正文/);assert.match(r.md,/> 转发原文[\s\S]+> 转发正文/);
   assert.doesNotMatch(r.md,/污染/);
  }));
 await test('微博文章卡片页只取正文且保留长文标题',()=>capture(
  '<article class="WB_artical"><h1>微博长文标题</h1><div class="author">原作者</div>'+
  '<div id="article_content"><p>微博长文正文</p><div class="related">推荐污染</div></div></article>',
  {url:'https://card.weibo.com/article/m/show/id/230940123'},(h,r)=>{
   assert.equal(r.meta.title,'微博长文标题');assert.equal(r.meta.type,'article');
   assert.equal(r.meta.postId,'230940123');assert.equal(r.meta.author,'原作者');
   assert.match(r.md,/微博长文正文/);assert.doesNotMatch(r.md,/推荐污染/);
  }));
 await test('X 匹配当前帖并保留引用，折叠正文会注明',()=>capture(
  tweet('41','other','旁帖污染')+tweet('42','sample','长帖当前可读正文',
   '<a data-testid="tweet-show-more-link" href="/sample/status/42">显示更多</a>'+
   '<div data-testid="quoteTweet"><div data-testid="User-Name">引用作者</div>'+
   '<a href="/quoted/status/99"><time>日期</time></a><div data-testid="tweetText">引用正文</div></div>'+
   '<div role="group">互动污染</div>'),
  {url:'https://x.com/sample/status/42'},(h,r)=>{
   assert.equal(r.meta.postId,'42');assert.equal(r.meta.authorId,'sample');
   assert.match(r.md,/> 引用原帖[\s\S]+quoted\/status\/99[\s\S]+> 引用正文/);
   assert.match(r.md,/当前页面可读/);assert.doesNotMatch(r.md,/旁帖污染|互动污染|显示更多/);
  }));
 await test('X 状态地址中优先取已展开的 Article，阅读地址也能匹配',async()=>{
  const article='<div data-testid="twitterArticleReadView"><h1>完整 Article 标题</h1>'+
   '<div data-testid="twitterArticleRichTextView"><p>Article 正文段落</p></div></div>';
  for (const [url,html] of [['https://x.com/sample/status/42',tweet('42','sample','摘要污染',article)],
    ['https://x.com/i/article/101',article]]) {
   await capture(html,{url},(h,r)=>{
    assert.equal(r.meta.type,'article');assert.equal(r.meta.title,'完整 Article 标题');
    assert.match(r.md,/Article 正文段落/);assert.doesNotMatch(r.md,/摘要污染/);
   });
  }
 });
 await test('X 串文需明确勾选，只有同作者候选且保持页面顺序',async()=>{
  const h=makeHarness(tweet('41','sample','第一条串文')+tweet('42','sample','当前目标帖')+
   tweet('43','other','陌生评论污染')+tweet('44','sample','第三条串文'),
   {url:'https://x.com/sample/status/42'});
  const q=id=>h.w.document.querySelector('#'+id);
  try {
   await h.api.clip();assert.match(h.api.getLastClip().md,/当前目标帖/);
   assert.doesNotMatch(h.api.getLastClip().md,/第一条串文|第三条串文/);
   q('scope-thread').onclick();
   const options=[...q('scope-options').querySelectorAll('input')];
   assert.equal(options.length,3);assert.ok(options[1].checked);
   assert.ok(q('scope-action').disabled);assert.doesNotMatch(q('scope-options').textContent,/陌生评论污染/);
   options[0].checked=true;options[0].onchange();
   await q('scope-action').onclick();
   const r=h.api.getLastClip();
   assert.equal(r.via,'thread');assert.equal(r.meta.itemCount,2);
   assert.match(r.md,/第一条串文[\s\S]+当前目标帖/);
   assert.doesNotMatch(r.md,/第三条串文|陌生评论污染/);
   assert.match(q('scope-label').textContent,/串文/);
   assert.equal(h.downloads.length,0);
  } finally {h.close();}
 });
 await test('知乎问题多回答列候选，选择后仅保留该回答和独立链接',async()=>{
  const answer=(id,name,content)=>'<div class="AnswerItem" data-answer-id="'+id+'">'+
   '<div class="AuthorInfo-name">'+name+'</div><div class="RichContent-inner">'+content+'</div></div>';
  const h=makeHarness('<h1>问题标题</h1>'+answer('12','甲','甲方回答')+answer('15','乙','乙方回答'),
   {url:'https://www.zhihu.com/question/111'});
  try {
   await h.api.clip();assert.equal(h.api.getLastClip(),null);
   const buttons=h.w.document.querySelectorAll('#scope-options button');
   assert.equal(buttons.length,2);assert.match(buttons[1].textContent,/乙 · #15/);
   await buttons[1].onclick();const r=h.api.getLastClip();
   assert.equal(r.meta.author,'乙');assert.equal(r.meta.postId,'15');
   assert.equal(r.meta.url,'https://www.zhihu.com/question/111/answer/15');
   assert.match(r.md,/乙方回答/);assert.doesNotMatch(r.md,/甲方回答/);
  } finally {h.close();}
 });
 await test('知乎专栏只取专栏正文，雪球 DOM 单帖保留ID',async()=>{
  await capture('<article class="Post"><h1 class="Post-Title">专栏标题</h1><div class="AuthorInfo-name">专栏作者</div>'+
   '<div class="Post-RichTextContainer"><div class="RichText">专栏正文</div></div>'+
   '<div class="comments">专栏评论污染</div></article>',{url:'https://zhuanlan.zhihu.com/p/123'},(h,r)=>{
    assert.equal(r.meta.title,'专栏标题');assert.equal(r.meta.postId,'123');assert.equal(r.meta.author,'专栏作者');
    assert.match(r.md,/专栏正文/);assert.doesNotMatch(r.md,/评论污染/);
   });
  await capture('<article data-status-id="16"><div class="status-name">雪球作者</div><div class="status-content">雪球目标帖</div></article>'+
   '<article data-status-id="17"><div class="status-content">相邻雪球帖污染</div></article>',
   {url:'https://xueqiu.com/123456789/16'},(h,r)=>{
    assert.equal(r.meta.postId,'16');assert.equal(r.meta.author,'雪球作者');
    assert.match(r.md,/雪球目标帖/);assert.doesNotMatch(r.md,/污染/);
   });
 });
 await test('已标识为其他帖的唯一候选也不会降级保存成目标正文',async()=>{
  for (const [url,html] of [
   ['https://x.com/sample/status/98',tweet('99','sample',text)],
   ['https://weibo.com/detail/98','<article mid="99"><div node-type="feed_list_content">'+text+'</div></article>'],
   ['https://www.zhihu.com/question/10/answer/98','<article class="AnswerItem" data-answer-id="99"><div class="RichText">'+text+'</div></article>'],
   ['https://xueqiu.com/123/98','<article data-status-id="99"><div class="status-content">'+text+'</div></article>']
  ]) {
   const h=makeHarness(html,{url});
   try {await h.api.clip();assert.equal(h.api.getLastClip(),null);assert.equal(h.w.document.querySelector('#scope-choice').hidden,false);}
   finally {h.close();}
  }
 });
 await test('优先高清并保留实际格式，二进制相同的不同地址只存一次',()=>capture(
  '<article><h1>附件名样例</h1><p>'+text+'</p>'+
  '<img src="https://img.example/small.jpg" srcset="https://img.example/medium.jpg 400w, https://img.example/large.jpg 1200w">'+
  '<img src="https://img.example/twin.png"><img src="https://img.example/animation.png">'+
  '<pre><code>![文档示例](https://img.example/code.png)</code></pre></article>',
  {cfg:{imageMode:'local'},gmRequest:d=>{
   if (d.url.endsWith('animation.png')) d.onload({status:200,response:new Blob(['GIF89a'],{type:'image/gif'}),
    responseHeaders:'content-type: image/gif'});
   else imageOK(d);
  }},async(h,r)=>{
   assert.ok(h.requests.some(d=>d.url.endsWith('large.jpg')));
   assert.ok(!h.requests.some(d=>/\/(?:small\.jpg|medium\.jpg|code\.png)$/.test(d.url)));
   assert.match(r.md,/!\[文档示例\]\(https:\/\/img\.example\/code\.png\)/);
   assert.equal(r.imageSummary.total,3);assert.equal(r.imageSummary.localized,3);
   assert.equal(r.assets.length,2);assert.match(r.assets[0].name,/^img01\.png$/);assert.match(r.assets[1].name,/^img03\.gif$/);
   const first=encodeURI(r.assets[0].path);
   assert.equal(r.md.split(first).length-1,2);
   await h.export();const files=await readZip(h.downloads[0].blob);
   const mdName=[...files.keys()].find(name=>name.endsWith('.md'));
   assert.ok(r.assets.every(a=>a.path.startsWith(mdName.slice(0,-3)+'.assets/')));
   assert.deepEqual(files.get(r.assets[0].path),png);
   assert.equal(files.get(r.assets[1].path).toString(),'GIF89a');
  }));
 await test('缺图原位编号，允许带缺图保存，重试只请求失败图片并保留编辑',async()=>{
  let available=false;
  const h=makeHarness('<article><p>'+text+'</p>'+
   '<p>第一图前</p><img src="https://pbs.twimg.com/media/missing?format=png&name=small" alt="第一张"><p>第一图后</p>'+
   '<img src="https://img.example/saved.png"><img src="https://img.example/always.png"><p>正文结束。</p></article>',
   {cfg:{imageMode:'local'},gmRequest:d=>{
     if (d.url.includes('saved.png') || (available && d.url.includes('name=orig'))) imageOK(d);
     else d.onerror();
   }});
  const q=id=>h.w.document.querySelector('#'+id);
  try {
   await h.api.clip();const first=h.api.getLastClip();
   assert.equal(first.imageSummary.failed,2);
   assert.match(first.md,/第一图前[\s\S]+name=small\)（图片 #01 未保存）[\s\S]+第一图后/);
   assert.match(first.md,/always\.png\)（图片 #03 未保存）/);
   assert.match(q('read-frame').srcdoc,/图片 #01 未保存/);
   assert.equal(q('uclip-openmd').textContent,'带缺图保存');
   await h.export();assert.equal(h.downloads.length,1);
   q('uclip-preview').value=first.md+'\n保留用户补充。';
   available=true;h.requests.length=0;
   await q('retry-images').onclick();const current=h.api.getLastClip();
   assert.equal(current.imageSummary.failed,1);
   assert.equal(current.assets.length,1);assert.equal(current.assets[0].path,first.assets[0].path);
   assert.match(q('uclip-preview').value,/保留用户补充/);
   assert.doesNotMatch(q('uclip-preview').value,/#01 未保存|name=small/);
   assert.match(q('uclip-preview').value,/#03 未保存/);
   assert.ok(h.requests.some(d=>d.url.includes('name=orig')));
   assert.ok(!h.requests.some(d=>d.url.includes('saved.png')));
  } finally {h.close();}
 });
 console.log('工作流通过 '+pass+' / 失败 0');
})().catch(e=>{console.error(e);process.exitCode=1;});
