from flask import Flask, request, jsonify
import requests
import os

app = Flask(__name__)

OPENAI_API_KEY = "sk-proj-NUNsKVQiOCWx1cqQQueutLos05DydkherSLYLb8QLs1d_irGov6zqvXy_FWlkxBak4O1pUu44eT3BlbkFJBE3M_47Nh_rQ5MrlEZCoo0uue7E0CmPNh09G000TdUMeyqwH9ooX6g3DHNoB3nknHayFUj9fBWCMA"

@app.route("/ai-chat", methods=["POST"])
def ai_chat():
data = request.json
messages = data.get("messages", [])

response = requests.post(
    "https://api.openai.com/v1/chat/completions",
    headers={
        "Authorization": f"Bearer {OPENAI_API_KEY}",
        "Content-Type": "application/json"
    },
    json={
        "model": "gpt-4o-mini",
        "messages": messages,
        "max_tokens": 700
    }
)

return jsonify(response.json())

if __name__ == "__main__":
    app.run(port=5000)
