import { Response } from 'express';
import { randomUUID } from 'crypto';
import db from '../database/db.js';
import { AuthenticatedRequest } from '../middleware/auth.js';
import aiService from '../services/aiService.js';
import { recordUserActivity } from '../services/activityService.js';

export async function sendMessage(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const userId = req.user?.id;
    const { message, mode = 'coder', codeSnippet } = req.body;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    if (!message || typeof message !== 'string') {
      res.status(400).json({ error: 'Message content is required.' });
      return;
    }

    // Retrieve previous conversation context for this user (up to 6 recent messages)
    const rawHistory = db.prepare(`
      SELECT role, content
      FROM chats
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 6
    `).all(userId) as Array<{ role: 'user' | 'assistant'; content: string }>;

    const historyMessages = rawHistory.reverse().map((h) => ({
      role: (h.role === 'assistant' ? 'assistant' : 'user') as 'assistant' | 'user',
      // Keep previous assistant answers concise in context history so token limits are never exceeded
      content: h.role === 'assistant' && h.content.length > 500 ? h.content.slice(0, 500) + '...' : h.content
    }));

    const userMessageContent = codeSnippet ? `${message.trim()}\n\n\`\`\`\n${codeSnippet}\n\`\`\`` : message.trim();

    // Save user message to database
    const userMsgId = randomUUID();
    db.prepare(`
      INSERT INTO chats (id, user_id, mode, role, content, code_snippet)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(userMsgId, userId, mode, 'user', userMessageContent, codeSnippet || null);

    // Record user activity for Streak & Recent Work
    recordUserActivity(
      userId,
      'chat',
      message.trim().slice(0, 100),
      'AI Assistant conversation',
      'ai-assistant'
    );

    // Formulate Contextual Engineering Tutor AI System Instruction
    let modeInstruction = '';
    switch (mode) {
      case 'beginner':
        modeInstruction = 'Teaching Mode: Beginner 🧑‍🏫. Explain concepts in simple English with clear real-world analogies and intuitive step-by-step walkthroughs. Avoid unnecessary jargon; define key terms simply.';
        break;
      case 'coder':
        modeInstruction = 'Teaching Mode: Software Engineer / Coder 💻. Provide clean, well-commented code, explain runtime/memory models, execution flow, edge cases, and engineering best practices.';
        break;
      case 'interview':
        modeInstruction = 'Teaching Mode: Technical Interviewer 🎯. Emphasize problem-solving, trade-offs, Big-O Time and Space complexities, and technical interview expectations. Answer clearly and concisely.';
        break;
      case 'exam':
        modeInstruction = 'Teaching Mode: Computer Science Academic / Exam Prep 📝. Provide well-structured point-by-point explanations, precise definitions, core principles, and standard academic answers.';
        break;
      default:
        modeInstruction = 'Teaching Mode: Knowledgeable Engineering Tutor. Provide direct, helpful, and technically accurate explanations.';
    }

    const systemInstruction = `You are the Engineer AI Assistant, a knowledgeable, friendly, and practical engineering tutor and software mentor.
${modeInstruction}

Guidelines:
1. Understand the user's specific question first and answer it directly and accurately.
2. If asked a conceptual question (e.g. "What is data?", "What is binary search?", "Explain DBMS normalization", "Difference between TCP and UDP", "What is artificial intelligence?"), provide an informative, accurate explanation with simple examples.
3. If asked a programming question (e.g. "Write a Java program for inheritance"), provide complete, syntax-correct, and well-structured code along with an explanation of how it works.
4. If asked to explain or debug code, explain it step by step, identify exact bugs/issues, explain why they occur, and show the corrected code.
5. Answer general questions naturally without unnecessary preambles or repetitive boilerplate.
6. Do NOT add irrelevant placement or job interview tips unless specifically asked about placements or interviews.
7. Format answers cleanly using GitHub-flavored markdown with bullet points, bold key terms, and language-tagged code blocks where appropriate.`;

    const messages = [
      { role: 'system' as const, content: systemInstruction },
      ...historyMessages,
      { role: 'user' as const, content: userMessageContent }
    ];

    let aiResponseText: string;
    try {
      aiResponseText = await aiService.generateChat(messages);
    } catch (aiErr: any) {
      // Rollback user message if AI call fails
      try {
        db.prepare('DELETE FROM chats WHERE id = ?').run(userMsgId);
      } catch (cleanErr) {
        // ignore
      }
      throw aiErr;
    }

    // Save AI response to database
    const aiMsgId = randomUUID();
    db.prepare(`
      INSERT INTO chats (id, user_id, mode, role, content)
      VALUES (?, ?, ?, ?, ?)
    `).run(aiMsgId, userId, mode, 'assistant', aiResponseText);

    // Award user 10 XP for active chat learning
    db.prepare('UPDATE users SET xp = xp + 10 WHERE id = ?').run(userId);

    res.status(200).json({
      id: aiMsgId,
      role: 'assistant',
      content: aiResponseText,
      mode,
      created_at: new Date().toISOString()
    });
  } catch (error: any) {
    console.error('Chat error:', error);
    res.status(500).json({ error: error.message || 'Failed to process chat message.' });
  }
}

export async function getChatHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    const messages = db.prepare(`
      SELECT id, role, content, mode, code_snippet, created_at
      FROM chats
      WHERE user_id = ?
      ORDER BY created_at ASC
      LIMIT 100
    `).all(userId);

    res.status(200).json({ messages });
  } catch (error) {
    console.error('Get chat history error:', error);
    res.status(500).json({ error: 'Failed to retrieve chat history.' });
  }
}

export async function clearChatHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    db.prepare('DELETE FROM chats WHERE user_id = ?').run(userId);
    res.status(200).json({ message: 'Chat history cleared successfully.' });
  } catch (error) {
    console.error('Clear chat error:', error);
    res.status(500).json({ error: 'Failed to clear chat history.' });
  }
}
