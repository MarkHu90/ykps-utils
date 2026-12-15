import "dotenv/config";

const corpId = process.env.WECOM_CORP_ID?.trim();
const corpSecret = process.env.WECOM_CORP_SECRET?.trim();
if (!corpId || !corpSecret) {
  console.error("WECOM_CORP_ID / WECOM_CORP_SECRET missing in .env");
  process.exit(1);
}

const base = (process.env.WECOM_API_BASE_URL ?? "https://qyapi.weixin.qq.com").replace(/\/$/, "");

async function call(path, { token, method = "POST", body } = {}) {
  const url = new URL(path, base);
  if (token) {
    url.searchParams.set("access_token", token);
  }
  const response = await fetch(url, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return {
      errcode: -1,
      errmsg: `non-json response (HTTP ${response.status}, ${response.headers.get("content-type") ?? "no content-type"})`,
      body: text.slice(0, 500),
    };
  }
}

const tokenUrl = new URL("/cgi-bin/gettoken", base);
tokenUrl.searchParams.set("corpid", corpId);
tokenUrl.searchParams.set("corpsecret", corpSecret);
const tokenResponse = await fetch(tokenUrl);
const tokenJson = await tokenResponse.json().catch(() => ({}));
if (tokenJson.errcode !== 0 || typeof tokenJson.access_token !== "string") {
  console.error("gettoken failed:", tokenJson.errcode, tokenJson.errmsg);
  process.exit(1);
}
const token = tokenJson.access_token;
console.log("gettoken: ok (expires_in =", tokenJson.expires_in, ")");

const now = Math.floor(Date.now() / 1000);
const starttime = Number(process.env.WECOM_INSPECT_START ?? now - 7 * 24 * 3600);
const endtime = Number(process.env.WECOM_INSPECT_END ?? now + 60);

let templateId = process.env.WECOM_INSPECT_TEMPLATE_ID?.trim();
let targetSpNo = process.env.WECOM_INSPECT_SP_NO?.trim();

if (!templateId || !targetSpNo) {
  const list = await call("/cgi-bin/oa/getapprovalinfo", {
    token,
    body: { starttime, endtime, cursor: 0, size: 100 },
  });
  console.log("getapprovalinfo:", list.errcode, list.errmsg ?? "");
  const rows = Array.isArray(list.data)
    ? list.data
    : Array.isArray(list.data?.data)
      ? list.data.data
      : [];
  if (list.errcode !== 0) {
    console.log(JSON.stringify(list).slice(0, 2000));
  } else {
    console.log("approval count:", rows.length, "next_cursor:", list.next_cursor ?? 0);
    for (const row of rows.slice(0, 20)) {
      console.log("-", {
        sp_no: row.sp_no,
        sp_status: row.sp_status,
        sp_name: row.sp_name,
        template_id: row.template_id,
        apply_time: row.apply_time,
      });
    }
    targetSpNo = targetSpNo ?? rows[0]?.sp_no;
    templateId = templateId ?? rows[0]?.template_id;
  }
}

if (templateId) {
  const template = await call("/cgi-bin/oa/gettemplatedetail", {
    token,
    body: { template_id: templateId },
  });
  console.log("gettemplatedetail:", template.errcode, template.errmsg ?? "");
  if (template.errcode === 0) {
    const names = template.template_names ?? [];
    console.log("template names:", names.map((item) => item.text));
    const controls = template.template_content?.controls ?? [];
    console.log("template controls:", controls.length);
    for (const item of controls) {
      const property = item.property ?? {};
      const title = Array.isArray(property.title)
        ? property.title.map((part) => part.text).join("")
        : property.title;
      console.log("-", {
        control: property.control,
        id: property.id,
        title,
        require: property.require,
      });
    }
  } else {
    console.log(JSON.stringify(template).slice(0, 2000));
  }
} else {
  console.log("No template_id found. Submit a test approval or set WECOM_INSPECT_TEMPLATE_ID.");
}

if (targetSpNo) {
  const detail = await call("/cgi-bin/oa/getapprovaldetail", {
    token,
    body: { sp_no: targetSpNo },
  });
  console.log("getapprovaldetail:", detail.errcode, detail.errmsg ?? "");
  if (detail.errcode === 0) {
    const info = detail.info ?? {};
    console.log("detail meta:", {
      sp_no: info.sp_no,
      sp_name: info.sp_name,
      sp_status: info.sp_status,
      template_id: info.template_id,
      apply_time: info.apply_time,
    });
    for (const item of info.apply_data?.contents ?? []) {
      const valueKeys = item.value && typeof item.value === "object"
        ? Object.keys(item.value)
        : typeof item.value;
      console.log("-", {
        id: item.id,
        control: item.control,
        title: item.title,
        valueKeys,
      });
    }
  }
} else {
  console.log("No sp_no found. Submit a test approval or set WECOM_INSPECT_SP_NO.");
}
