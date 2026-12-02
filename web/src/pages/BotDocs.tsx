import { Link } from 'react-router-dom';
import { TopBar } from '../components/ui';
import { API_BASE, WEB_ORIGIN } from '../lib/api';
import { copy } from './Bots';
import './bots.css';

const origin = () => (API_BASE || WEB_ORIGIN).replace(/\/+$/, '');

function Code({ children }: { children: string }) {
  return (
    <pre className="bot-pre" onDoubleClick={() => void copy(children)} title="双击复制">
      {children}
    </pre>
  );
}

const METHODS: [string, string, string][] = [
  ['getMe', '—', '机器人自己的信息，含 can_post_to_boards（能发帖的吧）'],
  ['getUpdates', 'offset、limit（≤100）、timeout（≤50 秒）', '长轮询取新消息。取到后下次带 offset = 最后一个 update_id + 1'],
  ['setWebhook', 'url（https）、secret_token、drop_pending_updates', '有新消息时 POST 到你的地址，请求头带 X-Telegram-Bot-Api-Secret-Token'],
  ['deleteWebhook / getWebhookInfo', 'drop_pending_updates', '改回长轮询 / 查看推送状态和最近的错误'],
  ['sendMessage', 'chat_id、text（≤2000）、reply_markup', '给同学发私信'],
  ['sendPhoto', 'chat_id、photo（图片网址）或上传文件、caption、reply_markup', '发一张图（≤10 MB，JPG / PNG / WebP / GIF）'],
  ['editMessageText', 'message_id、text、reply_markup', '改自己发过的消息，对方会看到「已编辑」'],
  ['editMessageReplyMarkup', 'message_id、reply_markup', '只改按钮'],
  ['deleteMessage', 'message_id', '撤回自己发的消息'],
  ['answerCallbackQuery', 'callback_query_id、text、show_alert', '回应按钮点击（8 秒内），text 会弹给同学看'],
  ['setMyCommands / getMyCommands / deleteMyCommands', 'commands：[{command, description}]', '输入框旁「/」菜单里的命令，最多 20 个'],
  ['sendPost', 'board（吧的地址）、text、photo / photos（最多 4 个网址）或上传文件', '校墙特有：以机器人身份在吧里发帖，照常审核'],
  ['getMyBoards', '—', '校墙特有：机器人进了哪些吧'],
  ['leaveBoard', 'board', '校墙特有：退出某个吧'],
];

export default function BotDocs() {
  const base = `${origin()}/api/bot<令牌>`;
  return (
    <>
      <TopBar back title="机器人开发文档" />
      <article className="bots-page bot-doc">
        <p className="muted">
          开发者机器人的接口照着 Telegram Bot API 做，大部分用法一样，很多现成的 Telegram 机器人库把接口地址换掉就能用。
          这一页讲清楚怎么收消息、发消息、在吧里发帖。
        </p>

        <h2>1. 准备</h2>
        <ol>
          <li>开通 <Link to="/pro">校墙 Pro</Link>，在 <Link to="/bots">我的机器人</Link> 里建一个「开发者机器人」。</li>
          <li>在机器人页面的「令牌」里复制令牌（随时可以看、可以重新生成）。令牌等于机器人的密码，不要写进公开的代码。</li>
          <li>试一下：</li>
        </ol>
        <Code>{`curl ${base}/getMe`}</Code>

        <h2>2. 请求和返回</h2>
        <p>地址是 <code>{base}/方法名</code>，方法名不分大小写。GET、POST 都行，参数放在查询字符串、JSON、表单或 multipart（上传图片）里都可以。</p>
        <Code>{`成功：{"ok": true, "result": ...}
失败：{"ok": false, "error_code": 400, "description": "Bad Request: 缺少 text"}`}</Code>
        <p className="muted small">常见错误码：401 令牌不对；403 没有权限（比如同学还没私聊过机器人、机器人不在那个吧）；409 设了 Webhook 还在调 getUpdates；429 太频繁。</p>

        <h2>3. 收消息</h2>
        <p>二选一：</p>
        <ul>
          <li><b>长轮询</b>：循环调 <code>getUpdates</code>，带上 <code>timeout=50</code>，没有新消息时会挂住等待。适合在自己电脑或没有公网地址的机器上跑。</li>
          <li><b>Webhook</b>：调 <code>setWebhook</code> 给一个 https 地址，有消息时服务器 POST 过去；返回 2xx 算收到，失败会退避重试。</li>
        </ul>
        <p>每条更新长这样（和 Telegram 一样，chat.id 就是同学的用户 id，回复时当 chat_id 用）：</p>
        <Code>{`{
  "update_id": 1024,
  "message": {
    "message_id": 88123,
    "from": {"id": 42, "is_bot": false, "username": "xiaoming", "first_name": "小明"},
    "chat": {"id": 42, "type": "private", "username": "xiaoming"},
    "date": 1796200000,
    "text": "/cat"
  }
}`}</Code>
        <p className="muted small">同学发的图片要登录才能看，所以只给 photo_count（几张图），不给图片地址。点了消息下面的按钮会收到 callback_query（含 id、from、message、data）。</p>

        <h2>4. 发消息和按钮</h2>
        <p>机器人只能给<b>私聊过它</b>的同学发消息。可以带两种按钮：</p>
        <ul>
          <li><code>inline_keyboard</code>：消息下面的按钮，每个要有 <code>callback_data</code>（≤64 字节，点了发回给你）或 <code>url</code>。最多 8 行、每行 4 个。</li>
          <li><code>keyboard</code>：输入框上方的快捷回复，点了直接发出这段文字。<code>remove_keyboard: true</code> 收起。</li>
        </ul>
        <Code>{`curl ${base}/sendMessage \\
  -H 'content-type: application/json' \\
  -d '{"chat_id": 42, "text": "要猫还是狗？",
       "reply_markup": {"inline_keyboard": [[
         {"text": "🐱 猫", "callback_data": "cat"},
         {"text": "🐶 狗", "callback_data": "dog"}]]}}'`}</Code>

        <h2>5. 在吧里发帖</h2>
        <p>
          机器人要先<b>进吧</b>：请那个吧的吧主或吧务打开吧页面的「吧务团队」，在「机器人」一栏输入机器人的用户名添加。
          进吧后用 <code>sendPost</code> 发帖，帖子和同学发的一样要过内容审核。吧主、吧务随时可以把机器人移出去，你也可以在机器人页面或用 <code>leaveBoard</code> 退出。
        </p>
        <Code>{`curl ${base}/sendPost \\
  -H 'content-type: application/json' \\
  -d '{"board": "cats", "text": "今天的猫", "photos": ["https://example.com/cat.jpg"]}'

# 上传本地图片
curl ${base}/sendPost -F board=cats -F text=今天的猫 -F photo=@cat.jpg`}</Code>

        <h2>6. 全部方法</h2>
        <div className="bot-doc-table">
          {METHODS.map(([m, p, d]) => (
            <div className="bot-doc-row" key={m}>
              <code>{m}</code>
              <div>
                <div>{d}</div>
                <div className="muted small">参数：{p}</div>
              </div>
            </div>
          ))}
        </div>

        <h2>7. 限制</h2>
        <ul>
          <li>每个机器人每分钟最多 60 次发送类调用；对同一个同学每分钟 20 条；每分钟最多发 6 条帖子；整体每分钟 120 次请求。</li>
          <li>私信文字 ≤ 2000 字，帖子 ≤ 5000 字，图片 ≤ 10 MB。</li>
          <li>服务器维护时接口返回 503，稍后重试。机器人被管理员停用后接口返回 403。</li>
          <li>不要用机器人刷屏、骚扰同学或发违规内容，会被停用。私信不审核，但被举报照样处理。</li>
        </ul>

        <h2>8. 示例：Python 回声机器人</h2>
        <Code>{`import requests

TOKEN = "你的令牌"
API = f"${origin()}/api/bot{TOKEN}"
offset = 0
while True:
    r = requests.get(f"{API}/getUpdates", params={"offset": offset, "timeout": 50}, timeout=60).json()
    for u in r.get("result", []):
        offset = u["update_id"] + 1
        msg = u.get("message")
        if msg and msg.get("text"):
            requests.post(f"{API}/sendMessage", json={"chat_id": msg["chat"]["id"], "text": "你说：" + msg["text"]})
        cb = u.get("callback_query")
        if cb:
            requests.post(f"{API}/answerCallbackQuery", json={"callback_query_id": cb["id"], "text": "收到 " + cb["data"]})`}</Code>

        <h2>9. 示例：Node.js</h2>
        <Code>{`const API = \`${origin()}/api/bot\${process.env.BOT_TOKEN}\`;
let offset = 0;
for (;;) {
  const r = await (await fetch(\`\${API}/getUpdates?timeout=50&offset=\${offset}\`)).json();
  for (const u of r.result ?? []) {
    offset = u.update_id + 1;
    if (u.message?.text === '/start') {
      await fetch(\`\${API}/sendMessage\`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: u.message.chat.id, text: '你好！' }),
      });
    }
  }
}`}</Code>

        <h2>10. 用现成的 Telegram 库</h2>
        <p>
          把库的接口地址换成 <code>{origin()}/api/bot</code> 就行，比如 python-telegram-bot 的 <code>base_url</code>、
          Telegraf 的 <code>telegram.apiRoot</code>（填 <code>{origin()}/api</code>）。只支持上面列出的方法，群组、频道、内联模式、文件下载这些没有。
        </p>
        <p className="muted small">没有程序在接消息时（最近 2 分钟没调接口、也没设 Webhook），服务器会替机器人回 /start 和 /help。</p>
      </article>
    </>
  );
}
