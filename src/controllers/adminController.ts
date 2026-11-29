import { Request, Response } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import prisma from '../config/prisma';
import { AppError } from '../utils/appError';

function buildCreatedAtFilter(from?: string, to?: string): Prisma.DateTimeFilter | undefined {
  const filter: Prisma.DateTimeFilter = {};

  if (from) {
    const start = new Date(`${from}T00:00:00.000Z`);
    if (Number.isNaN(start.getTime())) {
      throw new AppError(400, 'Format tanggal "from" tidak valid (gunakan YYYY-MM-DD).');
    }
    filter.gte = start;
  }

  if (to) {
    const end = new Date(`${to}T23:59:59.999Z`);
    if (Number.isNaN(end.getTime())) {
      throw new AppError(400, 'Format tanggal "to" tidak valid (gunakan YYYY-MM-DD).');
    }
    filter.lte = end;
  }

  return Object.keys(filter).length > 0 ? filter : undefined;
}

export const listLoginActivities = async (req: Request, res: Response) => {
  const query = z
    .object({
      event: z.enum(['LOGIN_SUCCESS', 'LOGIN_FAILED', 'LOGOUT']).optional(),
      role: z.enum(['ADMIN', 'BUYER']).optional(),
      q: z.string().trim().optional(),
      search: z.string().trim().optional(),
      email: z.string().trim().optional(),
      from: z.string().trim().optional(),
      to: z.string().trim().optional(),
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
    })
    .parse(req.query);

  const keyword = query.q || query.search || query.email;
  const createdAt = buildCreatedAtFilter(query.from, query.to);

  const where: Prisma.LoginActivityWhereInput = {
    ...(query.event ? { event: query.event } : {}),
    ...(query.role ? { role: query.role } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(keyword
      ? {
          OR: [
            { emailAttempted: { contains: keyword } },
            { user: { name: { contains: keyword } } },
          ],
        }
      : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.loginActivity.count({ where }),
    prisma.loginActivity.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            username: true,
            email: true,
            role: true,
          },
        },
      },
    }),
  ]);

  res.json({
    data: rows,
    meta: {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  });
};

export const getLoginActivitiesSummary = async (req: Request, res: Response) => {
  const query = z
    .object({
      from: z.string().trim().optional(),
      to: z.string().trim().optional(),
      role: z.enum(['ADMIN', 'BUYER']).optional(),
    })
    .parse(req.query);

  const createdAt = buildCreatedAtFilter(query.from, query.to);
  const baseWhere: Prisma.LoginActivityWhereInput = {
    ...(query.role ? { role: query.role } : {}),
    ...(createdAt ? { createdAt } : {}),
  };

  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const [total, successCount, failedCount, logoutCount, buyerSuccessCount, todayCount] =
    await Promise.all([
      prisma.loginActivity.count({ where: baseWhere }),
      prisma.loginActivity.count({ where: { ...baseWhere, event: 'LOGIN_SUCCESS' } }),
      prisma.loginActivity.count({ where: { ...baseWhere, event: 'LOGIN_FAILED' } }),
      prisma.loginActivity.count({ where: { ...baseWhere, event: 'LOGOUT' } }),
      prisma.loginActivity.count({
        where: { ...baseWhere, event: 'LOGIN_SUCCESS', role: 'BUYER' },
      }),
      prisma.loginActivity.count({
        where: {
          ...(query.role ? { role: query.role } : {}),
          createdAt: { gte: startOfToday },
        },
      }),
    ]);

  res.json({
    data: {
      total,
      successCount,
      failedCount,
      logoutCount,
      buyerSuccessCount,
      todayCount,
    },
  });
};
