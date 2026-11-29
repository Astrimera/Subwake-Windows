using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Json = System.Collections.Generic.Dictionary<string, object>;

internal sealed class LocalWorkspace : Form
{
    private readonly Uri address;
    private readonly string defaultDirectory;
    private readonly ListBox chats = new ListBox { Dock = DockStyle.Fill, IntegralHeight = false };
    private readonly ComboBox models = new ComboBox { Width = 260, DropDownStyle = ComboBoxStyle.DropDownList };
    private readonly RichTextBox transcript = TextPanel();
    private readonly RichTextBox details = TextPanel();
    private readonly TextBox composer = new TextBox { Multiline = true, Dock = DockStyle.Fill, ScrollBars = ScrollBars.Vertical };
    private readonly Label directoryLabel = new Label { Dock = DockStyle.Fill, AutoEllipsis = true };
    private readonly Label status = new Label { Dock = DockStyle.Fill, AutoEllipsis = true, Text = "正在连接…" };
    private readonly Button send = new Button { Text = "发送", Dock = DockStyle.Right };
    private readonly Button approval = new Button { Text = "处理待确认请求", Dock = DockStyle.Bottom, Enabled = false };
    private readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer { Interval = 700 };
    private readonly Dictionary<string, Json> messages = new Dictionary<string, Json>();
    private List<Json> sessions = new List<Json>();
    private List<Json> connections = new List<Json>();
    private List<Json> requests = new List<Json>();
    private string session;
    private string directory;
    private string pendingText;
    private string pendingId;
    private bool drafting;
    private bool polling;
    private bool rendering;
    private bool sending;
    private long revision = -1;

    internal LocalWorkspace(string connection, string workspace)
    {
        address = new Uri(connection);
        if (address.Scheme != "http" || address.Host != "127.0.0.1" || address.Fragment.Length < 2)
            throw new IOException("本机协调服务地址无效。");
        defaultDirectory = directory = workspace;
        Text = "Subwake | 本机工作区";
        ClientSize = new Size(1120, 720);
        MinimumSize = new Size(850, 540);
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Microsoft YaHei UI", 9);
        directoryLabel.Text = directory;

        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 2, ColumnCount = 3, Padding = new Padding(12) };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 19));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 56));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 25));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 38));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        var header = new FlowLayoutPanel { Dock = DockStyle.Fill };
        header.Controls.Add(Action("模型与连接", EditModels));
        header.Controls.Add(Action("退出本机账号", () => { DialogResult = DialogResult.Retry; Close(); }));
        layout.Controls.Add(header, 0, 0);
        layout.SetColumnSpan(header, 3);

        var sidebar = new Panel { Dock = DockStyle.Fill, Padding = new Padding(0, 0, 8, 0) };
        var newChat = Action("新建会话", () => Choose(null));
        newChat.Dock = DockStyle.Top;
        sidebar.Controls.Add(chats);
        sidebar.Controls.Add(newChat);
        layout.Controls.Add(sidebar, 0, 1);
        chats.SelectedIndexChanged += (sender, args) => {
            if (!rendering && !sending && chats.SelectedIndex >= 0) Choose(sessions[chats.SelectedIndex]);
        };

        var center = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 5, ColumnCount = 1 };
        foreach (var row in new[] { new RowStyle(SizeType.Absolute, 32), new RowStyle(SizeType.Absolute, 24),
            new RowStyle(SizeType.Percent, 100), new RowStyle(SizeType.Absolute, 78), new RowStyle(SizeType.Absolute, 32) })
            center.RowStyles.Add(row);
        var choices = new FlowLayoutPanel { Dock = DockStyle.Fill, WrapContents = false };
        choices.Controls.Add(models);
        choices.Controls.Add(Action("工作目录…", SelectDirectory));
        choices.Controls.Add(Action("对话摘要", ShowSummary));
        center.Controls.Add(choices, 0, 0);
        center.Controls.Add(directoryLabel, 0, 1);
        center.Controls.Add(transcript, 0, 2);
        center.Controls.Add(composer, 0, 3);
        var bottom = new Panel { Dock = DockStyle.Fill };
        bottom.Controls.Add(status);
        bottom.Controls.Add(send);
        center.Controls.Add(bottom, 0, 4);
        send.Click += (sender, args) => SendMessage();
        composer.KeyDown += (sender, args) => {
            if (args.Control && args.KeyCode == Keys.Enter) { args.SuppressKeyPress = true; SendMessage(); }
        };
        layout.Controls.Add(center, 1, 1);

        var side = new Panel { Dock = DockStyle.Fill, Padding = new Padding(8, 0, 0, 0) };
        side.Controls.Add(details);
        side.Controls.Add(approval);
        side.Controls.Add(new Label { Text = "子代理与任务", Dock = DockStyle.Top, Height = 24 });
        approval.Click += (sender, args) => Reply();
        layout.Controls.Add(side, 2, 1);
        Controls.Add(layout);

        poll.Tick += (sender, args) => RefreshState();
        Shown += async (sender, args) => {
            await Run(async () => await RefreshModels(null));
            if (!IsDisposed) { poll.Start(); RefreshState(); }
        };
        FormClosed += (sender, args) => poll.Dispose();
    }

    private static Button Action(string label, Action action)
    {
        var button = new Button { Text = label, AutoSize = true };
        button.Click += (sender, args) => action();
        return button;
    }
    private static RichTextBox TextPanel()
    {
        return new RichTextBox { Dock = DockStyle.Fill, ReadOnly = true, BackColor = SystemColors.Window, DetectUrls = false };
    }
    private static string Str(Json value, string name)
    {
        object result;
        return value != null && value.TryGetValue(name, out result) ? Convert.ToString(result) : "";
    }
    private static Json Object(Json value, string name)
    {
        object result;
        return value != null && value.TryGetValue(name, out result) ? result as Json : null;
    }
    private static List<Json> List(Json result, string name)
    {
        object value;
        var items = result.TryGetValue(name, out value) ? value as IEnumerable : null;
        return items == null ? new List<Json>() : items.Cast<object>().OfType<Json>().ToList();
    }

    private async Task<Json> Request(string route, Json body = null)
    {
        var serializer = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024 };
        var request = (HttpWebRequest)WebRequest.Create(new Uri(address, route));
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Headers["Authorization"] = "Bearer " + address.Fragment.Substring(1);
        if (body != null)
        {
            byte[] data = Encoding.UTF8.GetBytes(serializer.Serialize(body));
            request.Method = "POST";
            request.ContentType = "application/json";
            request.ContentLength = data.Length;
            request.Headers["Origin"] = address.GetLeftPart(UriPartial.Authority);
            using (var stream = await request.GetRequestStreamAsync()) await stream.WriteAsync(data, 0, data.Length);
        }
        WebResponse failure;
        try
        {
            using (var response = await request.GetResponseAsync())
            using (var reader = new StreamReader(response.GetResponseStream()))
                return serializer.Deserialize<Json>(await reader.ReadToEndAsync());
        }
        catch (WebException error)
        {
            if (error.Response == null) throw;
            failure = error.Response;
        }
        using (failure)
        using (var reader = new StreamReader(failure.GetResponseStream()))
            throw new IOException(Str(serializer.Deserialize<Json>(await reader.ReadToEndAsync()), "error"));
    }

    private async Task Run(Func<Task> operation)
    {
        try { await operation(); }
        catch (Exception error) { if (!IsDisposed) status.Text = error.Message; }
    }

    private void Choose(Json entry)
    {
        if (sending) return;
        session = entry == null ? null : Str(entry, "id");
        drafting = entry == null;
        directory = entry == null ? defaultDirectory : Str(entry, "cwd");
        directoryLabel.Text = directory;
        pendingText = pendingId = null;
        revision = -1;
        messages.Clear();
        transcript.Clear();
        details.Clear();
        approval.Enabled = false;
        var matching = connections.FindIndex(model => Str(model, "id") == Str(entry, "model"));
        if (matching >= 0) models.SelectedIndex = matching;
        if (drafting) chats.ClearSelected();
        composer.Focus();
    }

    private void SelectDirectory()
    {
        using (var dialog = new FolderBrowserDialog { SelectedPath = directory })
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            directoryLabel.Text = directory = dialog.SelectedPath;
        }
    }

    private async void RefreshState()
    {
        if (polling || IsDisposed) return;
        polling = true;
        try
        {
            var target = session;
            var over = await Request("/api/coordinator/state?session=" + Uri.EscapeDataString(target ?? "") + "&after=" + revision);
            if (IsDisposed || target != session) return;
            revision = Convert.ToInt64(over["revision"]);
            sessions = List(over, "sessions");
            if (!drafting && session == null)
                Choose(sessions.Find(entry => Str(entry, "id") == Str(over, "selected")));
            var selection = sessions.FindIndex(entry => Str(entry, "id") == session);
            rendering = true;
            try
            {
                var labels = sessions.Select(entry => Str(entry, "title")).ToArray();
                if (!chats.Items.Cast<string>().SequenceEqual(labels))
                {
                    chats.Items.Clear();
                    chats.Items.AddRange(labels);
                }
                chats.SelectedIndex = selection;
            }
            finally { rendering = false; }
            if (selection < 0) return;
            if (Str(over, "full") == "True") messages.Clear();
            foreach (var message in List(over, "messages")) messages[Str(message, "id")] = message;
            var text = string.Join("\n\n", messages.Values.Where(message => new[] { "user", "assistant", "progress" }.Contains(Str(message, "role")))
                .OrderBy(message => Convert.ToDouble(message["created"])).Select(message =>
                    (Str(message, "role") == "user" ? "你" : "Subwake") + "\n" + Str(message, "text")));
            if (transcript.Text != text)
            {
                transcript.Text = text;
                transcript.SelectionStart = transcript.TextLength;
                transcript.ScrollToCaret();
            }
            var root = Str(sessions[selection], "thread_id");
            var tasks = List(over, "tasks").Select(task => Str(task, "title") + " · " + Str(task, "state"));
            var agents = List(over, "agents").Where(agent => Str(agent, "thread_id") != root).Select(agent =>
                string.Join("\n", new[] { "name", "status", "model", "task_summary", "reasoning_summary", "latest_reply" }
                    .Select(name => Str(agent, name)).Where(value => !string.IsNullOrEmpty(value))));
            details.Text = string.Join("\n\n", tasks.Concat(agents));
            requests = List(over, "requests");
            approval.Enabled = requests.Count > 0;
            var error = Str(sessions[selection], "error");
            if (!sending) status.Text = error.Length > 0 ? error :
                string.IsNullOrEmpty(Str(over, "awaitingReplySince")) ? "就绪" : "Subwake 正在处理…";
        }
        catch (Exception error) { if (!IsDisposed) status.Text = error.Message; }
        finally { polling = false; }
    }

    private async void SendMessage()
    {
        string text = composer.Text.Trim();
        if (sending || text.Length == 0) return;
        if (models.SelectedIndex < 0) { status.Text = "请选择一个 API 模型。"; return; }
        var model = Str(connections[models.SelectedIndex], "id");
        sending = true;
        send.Enabled = false;
        if (pendingId == null || pendingText != text) { pendingId = Guid.NewGuid().ToString(); pendingText = text; }
        await Run(async () => {
            if (session == null)
            {
                var created = await Request("/api/coordinator/session", new Json { {"cwd", directory}, {"model", model} });
                session = Str(created, "id");
                drafting = false;
            }
            else
            {
                await Request("/api/coordinator/settings", new Json { {"session_id", session}, {"model", model}, {"cwd", directory} });
            }
            await Request("/api/coordinator/message", new Json { {"session_id", session}, {"id", pendingId}, {"text", text} });
            if (!IsDisposed && composer.Text.Trim() == text) composer.Clear();
            pendingId = pendingText = null;
            status.Text = "已发送";
        });
        sending = false;
        if (!IsDisposed) { send.Enabled = true; revision = -1; }
    }

    private async Task RefreshModels(string selected)
    {
        connections = List(await Request("/api/custom-models"), "models");
        if (IsDisposed) return;
        int index = connections.FindIndex(item => Str(item, "id") == selected);
        models.Items.Clear();
        models.Items.AddRange(connections.Select(item => Str(item, "name") + " · " + Str(item, "model")).ToArray());
        if (connections.Count > 0) models.SelectedIndex = Math.Max(0, index);
        else status.Text = "请在「模型与连接」添加 API 模型。";
    }

    private async void EditModels()
    {
        await Run(async () => {
            var state = await Request("/api/model-connections");
            var choices = new[] { "自动 · 最低已知费用" }.Concat(connections.Select(model => Str(model, "name"))).ToArray();
            var entries = new[] { "显示名称（选填）", "模型 ID", "API 地址", "API Key（选填）", "协议", "思考等级（选填）", "摘要模型" };
            var fields = new Control[] { new TextBox(), new TextBox(), new TextBox(), new TextBox { UseSystemPasswordChar = true },
                Select(new[] { "Responses", "Chat Completions" }), Select(new[] { "", "low", "medium", "high", "xhigh" }), Select(choices) };
            var summary = (ComboBox)fields[6];
            summary.SelectedIndex = Math.Max(0, 1 + connections.FindIndex(model => Str(model, "id") == Str(state, "promptSummaryModel")));
            using (var dialog = FormWithFields("模型与连接", entries, fields, "保存"))
            {
                if (dialog.ShowDialog(this) != DialogResult.OK) return;
                if (fields[1].Text.Trim().Length > 0 || fields[2].Text.Trim().Length > 0)
                {
                    var model = await Request("/api/custom-models/add", new Json { {"name",fields[0].Text},
                        {"model",fields[1].Text}, {"url",fields[2].Text}, {"api_key",fields[3].Text},
                        {"protocol",((ComboBox)fields[4]).SelectedIndex == 1 ? "chat_completions" : "responses"},
                        {"efforts", fields[5].Text.Length == 0 ? new string[0] : new[] {fields[5].Text}} });
                    await RefreshModels(Str(model, "id"));
                }
                await Request("/api/prompt-summary-settings", new Json {
                    {"model_id", summary.SelectedIndex > 0 ? Str(connections[summary.SelectedIndex-1], "id") : null}
                });
            }
        });
    }

    private static ComboBox Select(string[] entries)
    {
        var select = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
        select.Items.AddRange(entries);
        select.SelectedIndex = 0;
        return select;
    }
    private static Form FormWithFields(string title, string[] labels, Control[] fields, string ok)
    {
        var form = new Form { Text = title, ClientSize = new Size(470, 53 * fields.Length + 45),
            StartPosition = FormStartPosition.CenterParent, FormBorderStyle = FormBorderStyle.FixedDialog,
            MaximizeBox = false, MinimizeBox = false };
        var panel = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, AutoScroll = true, Padding = new Padding(12) };
        for (int i = 0; i < fields.Length; i++)
        {
            panel.Controls.Add(new Label { Text = labels[i], AutoSize = true, MaximumSize = new Size(430, 0) });
            fields[i].Dock = DockStyle.Top;
            panel.Controls.Add(fields[i]);
        }
        var save = new Button { Text = ok, DialogResult = DialogResult.OK, AutoSize = true };
        panel.Controls.Add(save);
        form.AcceptButton = save;
        form.Controls.Add(panel);
        return form;
    }

    private async void ShowSummary()
    {
        var selected = session;
        if (selected == null) return;
        await Run(async () => {
            await Request("/api/coordinator/summary", new Json { {"session_id", selected}, {"retry", true} });
            var state = await Request("/api/coordinator/state?session=" + Uri.EscapeDataString(selected));
            var value = Object(List(state, "sessions").Find(entry => Str(entry, "id") == selected), "prompt_summary");
            var text = Str(value, "text");
            var error = Str(value, "error");
            if (text.Length == 0) text = error.Length > 0 ? error :
                value == null ? "提交提示词后生成摘要。" : "正在更新摘要，请稍后查看。";
            if (!IsDisposed) MessageBox.Show(this, text, "对话摘要", MessageBoxButtons.OK, MessageBoxIcon.Information);
        });
    }

    private async void Reply()
    {
        var request = requests.FirstOrDefault();
        if (request == null) return;
        var parameters = Object(request, "params") ?? new Json();
        var body = new Json { {"request_id", Str(request, "id")} };
        if (Str(request, "method").EndsWith("requestUserInput", StringComparison.Ordinal))
        {
            var questions = List(parameters, "questions");
            var answers = new Json();
            foreach (var question in questions)
            {
                string choices = string.Join(" / ", List(question, "options").Select(option => Str(option, "label")));
                var answer = new TextBox();
                using (var dialog = FormWithFields(Str(question, "header"), new[] {Str(question, "question") + "\n" + choices},
                    new Control[] { answer }, "提交"))
                {
                    if (dialog.ShowDialog(this) != DialogResult.OK) return;
                    answers[Str(question, "id")] = answer.Text;
                }
            }
            body["answers"] = answers;
        }
        else
        {
            var decision = MessageBox.Show(this, Str(parameters, "command") + "\n" + Str(parameters, "reason"),
                "Subwake 操作确认", MessageBoxButtons.YesNoCancel);
            if (decision == DialogResult.Cancel) return;
            body["decision"] = decision == DialogResult.Yes ? "accept" : "decline";
        }
        await Run(async () => { await Request("/api/coordinator/reply", body); });
    }
}
