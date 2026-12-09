#!/bin/bash
# Cloudflare Worker 一键配置脚本
# 用法：在本文件所在目录执行  bash setup-worker.sh

set -e
echo "=== Cloudflare Worker 配置向导 ==="

# 1. 检查 Node/npm
if ! command -v npx >/dev/null 2>&1; then
  echo "❌ 未找到 npx。请先安装 Node.js（https://nodejs.org），再运行本脚本。"
  exit 1
fi

# 2. 登录 Cloudflare（首次需要，会打开浏览器授权）
echo "→ 检查 Cloudflare 登录状态..."
if ! npx wrangler whoami >/dev/null 2>&1; then
  echo "→ 未登录，正在打开浏览器授权..."
  npx wrangler login
fi

# 3. 提示输入密钥（输入内容不会显示在屏幕上）
echo "→ 请依次输入以下密钥（输入后回车）："
read -rsp "   Notion Integration Token (secret_...): " TOKEN; echo
read -rsp "   Notion Database ID (32位): " DBID; echo
read -rsp "   管理员密码: " PWD; echo

# 4. 写入 Worker Secrets
echo "→ 写入密钥..."
printf "%s" "$TOKEN" | npx wrangler secret put NOTION_TOKEN
printf "%s" "$DBID"  | npx wrangler secret put NOTION_DATABASE_ID
printf "%s" "$PWD"   | npx wrangler secret put ADMIN_PASSWORD

# 5. 部署
echo "→ 部署 Worker..."
npx wrangler deploy

echo "✅ 完成！"
echo "   健康检查：访问 https://coffee-journal-api.<你的账号>.workers.dev/debug"
echo "   数据接口：https://coffee-journal-api.<你的账号>.workers.dev/"
