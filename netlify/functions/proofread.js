exports.handler = async (event, context) => {
  context.callbackWaitsForEmptyEventLoop = false;

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const { contextStr, prompt, text, pdfBase64, imageBase64, apiKey, model } = JSON.parse(event.body);
    const modelToUse = model || 'claude-sonnet-5-6';

    let messageContent;

    if (pdfBase64) {
      // PDF path: native document understanding
      messageContent = [
        {
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 }
        },
        { type: 'text', text: (contextStr || '') + (prompt || '') }
      ];
    } else if (imageBase64) {
      // Image path: vision-based proofreading
      // Detect media type from base64 header; default to jpeg
      let mediaType = 'image/jpeg';
      if (imageBase64.startsWith('/9j/')) {
        mediaType = 'image/jpeg';
      } else if (imageBase64.startsWith('iVBOR')) {
        mediaType = 'image/png';
      }
      messageContent = [
        {
          type: 'image',
          source: { type: 'base64', media_type: mediaType, data: imageBase64 }
        },
        { type: 'text', text: (contextStr || '') + (prompt || '') }
      ];
    } else {
      // Plain text path
      messageContent = (contextStr || '') + (prompt || '') + (text || '');
    }

    const headers = {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    };

    if (pdfBase64) {
      headers['anthropic-beta'] = 'pdfs-2024-09-25';
    }

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: modelToUse,
        max_tokens: 25000,
        stream: true,
        output_config: { effort: 'low' },
        system: "You are an experienced proofreader...",
        messages: [{ role: 'user', content: messageContent }]
      })
    });

    if (!response.ok) {
      const errorData = await response.json();
      return {
        statusCode: response.status,
        body: JSON.stringify({ error: errorData.error?.message || 'Claude API error' })
      };
    }

    // Collect the full streamed response
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let fullText = '';
    let streamError = null;
    let buffer = ''; // holds a line that is split across two network chunks

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n');
      buffer = parts.pop(); // the last piece may be incomplete, so keep it for next time
      const lines = parts.filter(line => line.startsWith('data: '));

      for (const line of lines) {
        const data = line.slice(6);
        if (data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data);
          if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
            fullText += parsed.delta.text;
          } else if (parsed.type === 'error') {
            // Anthropic can send an error event mid-stream even after the
            // initial HTTP response was 200 OK (overloaded_error, api_error,
            // rate_limit_error, etc.) — capture the real reason instead of
            // silently dropping it and reporting a generic empty response.
            streamError = parsed.error?.message || parsed.error?.type || 'Unknown stream error';
          }
        } catch (e) {
          // skip malformed chunks
        }
      }
    }

    if (streamError) {
      return {
        statusCode: 502,
        body: JSON.stringify({ error: `Claude API stream error: ${streamError}` })
      };
    }

    if (!fullText) {
      return {
        statusCode: 500,
        body: JSON.stringify({ error: 'Empty response received from Claude stream' })
      };
    }

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Netlify-CDN-Cache-Control': 'no-store',
        'Netlify-Vary': 'query,body'
      },
      body: JSON.stringify({
        content: [{ type: 'text', text: fullText }]
      })
    };

  } catch (error) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: error.message, type: 'function_error' })
    };
  }
};
