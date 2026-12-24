import type { Pool } from 'pg';
import type { SearchIssuesInput } from '../../schemas/assistant.schema.js';

export interface IssueRecord {
  issueKey: string;
  title: string;
  description: string;
  severity: 'P0' | 'P1' | 'P2' | 'P3';
  status: 'open' | 'investigating' | 'mitigated' | 'resolved';
  service: string;
  ownerTeam: string;
  createdAt: string;
  updatedAt: string;
}

interface IssueRow {
  issue_key: string;
  title: string;
  description: string;
  severity: 'P0' | 'P1' | 'P2' | 'P3';
  status: 'open' | 'investigating' | 'mitigated' | 'resolved';
  service: string;
  owner_team: string;
  created_at: Date;
  updated_at: Date;
}

function mapIssue(row: IssueRow): IssueRecord {
  return {
    issueKey: row.issue_key,
    title: row.title,
    description: row.description,
    severity: row.severity,
    status: row.status,
    service: row.service,
    ownerTeam: row.owner_team,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class IssueRepository {
  constructor(private readonly pool: Pool) {}

  async listAll(): Promise<IssueRecord[]> {
    const res = await this.pool.query<IssueRow>(
      `SELECT issue_key, title, description, severity, status, service, owner_team, created_at, updated_at
       FROM issues
       ORDER BY issue_key ASC`,
    );
    return res.rows.map(mapIssue);
  }

  async findByKey(issueKey: string): Promise<IssueRecord | null> {
    const res = await this.pool.query<IssueRow>(
      `SELECT issue_key, title, description, severity, status, service, owner_team, created_at, updated_at
       FROM issues
       WHERE issue_key = $1`,
      [issueKey],
    );
    return res.rows[0] ? mapIssue(res.rows[0]) : null;
  }

  async search(input: SearchIssuesInput): Promise<IssueRecord[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (input.severity) {
      params.push(input.severity);
      conditions.push(`severity = $${params.length}`);
    }

    if (input.status) {
      params.push(input.status);
      conditions.push(`status = $${params.length}`);
    }

    if (input.query && input.query.trim().length > 0) {
      params.push(`%${input.query.trim()}%`);
      const p = `$${params.length}`;
      conditions.push(
        `(issue_key ILIKE ${p} OR title ILIKE ${p} OR description ILIKE ${p} OR service ILIKE ${p} OR owner_team ILIKE ${p})`,
      );
    }

    params.push(input.limit);
    const limitParam = `$${params.length}`;
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const res = await this.pool.query<IssueRow>(
      `SELECT issue_key, title, description, severity, status, service, owner_team, created_at, updated_at
       FROM issues
       ${whereClause}
       ORDER BY severity ASC, issue_key ASC
       LIMIT ${limitParam}`,
      params,
    );

    return res.rows.map(mapIssue);
  }
}
