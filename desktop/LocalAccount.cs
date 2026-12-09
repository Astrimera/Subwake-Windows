using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed class LocalAccount : Form
{
    private readonly string supervisor;
    private readonly TextBox email = new TextBox();
    private readonly TextBox password = new TextBox();
    private readonly Label status = new Label();
    private readonly Button signIn = new Button { Text = "登录", AutoSize = true };
    private readonly Button signUp = new Button { Text = "创建本机账号", AutoSize = true };
    private readonly Button chatGpt = new Button { Text = "用 ChatGPT 登录", AutoSize = true };
    internal string Profile { get; private set; }

    internal LocalAccount(string supervisor)
    {
        this.supervisor = supervisor;
        Text = "Subwake | 本机账号";
        ClientSize = new Size(462, 250);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        Font = new Font("Microsoft YaHei UI", 9);
        AcceptButton = signIn;

        var fields = new TableLayoutPanel { ColumnCount = 1, Dock = DockStyle.Fill, Padding = new Padding(18) };
        fields.Controls.Add(new Label { Text = "邮箱", AutoSize = true });
        email.Dock = DockStyle.Top;
        email.MaxLength = 254;
        fields.Controls.Add(email);
        fields.Controls.Add(new Label { Text = "Subwake 密码", AutoSize = true });
        password.Dock = DockStyle.Top;
        password.UseSystemPasswordChar = true;
        password.MaxLength = 256;
        fields.Controls.Add(password);
        var buttons = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill };
        buttons.Controls.AddRange(new Control[] { signIn, signUp, chatGpt });
        fields.Controls.Add(buttons);
        status.Dock = DockStyle.Fill;
        fields.Controls.Add(status);
        Controls.Add(fields);
        signIn.Click += (sender, args) => Login(false);
        signUp.Click += (sender, args) => Login(true);
        chatGpt.Click += (sender, args) => { DialogResult = DialogResult.OK; Close(); };
    }

    private async void Login(bool create)
    {
        string name = email.Text;
        string secret = password.Text;
        signIn.Enabled = signUp.Enabled = chatGpt.Enabled = false;
        status.Text = "正在打开本机工作区…";
        password.Clear();
        try
        {
            Profile = await Task.Run(() => Authenticate(name, secret, create));
            if (IsDisposed) return;
            DialogResult = DialogResult.OK;
            Close();
        }
        catch (Exception error)
        {
            if (IsDisposed) return;
            status.Text = error.Message;
            signIn.Enabled = signUp.Enabled = chatGpt.Enabled = true;
            password.Focus();
        }
    }

    private string Authenticate(string name, string secret, bool create)
    {
        var json = new JavaScriptSerializer();
        var request = new Dictionary<string, object> { {"email", name}, {"password", secret}, {"create", create} };
        var start = new ProcessStartInfo(supervisor, "--local-account") {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true,
            StandardOutputEncoding = Encoding.UTF8
        };
        using (var process = Process.Start(start))
        {
            var bytes = Encoding.UTF8.GetBytes(json.Serialize(request));
            var input = process.StandardInput.BaseStream;
            input.Write(bytes, 0, bytes.Length);
            input.Flush();
            process.StandardInput.Close();
            Array.Clear(bytes, 0, bytes.Length);
            var output = process.StandardOutput.ReadToEndAsync();
            if (!process.WaitForExit(45000))
            {
                process.Kill();
                throw new IOException("本机账号验证超时。");
            }
            if (process.ExitCode != 0) throw new IOException("无法验证本机账号。");
            var result = json.Deserialize<Dictionary<string, object>>(output.GetAwaiter().GetResult());
            if (result.ContainsKey("error")) throw new IOException((string)result["error"]);
            string profile = (string)result["profile"];
            if (!Path.IsPathRooted(profile)) throw new IOException("本机工作区地址无效。");
            return profile;
        }
    }
}
