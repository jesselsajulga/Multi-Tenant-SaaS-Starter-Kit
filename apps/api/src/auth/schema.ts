import { z } from "zod";

const newPassword = z.string().min(8);

export const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: newPassword,
});

export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string(),
});

export type LoginInput = z.infer<typeof loginSchema>;

export const verifyEmailSchema = z.object({ token: z.string().min(1) });

export const forgotPasswordSchema = registerSchema.pick({ email: true });

export const resetPasswordSchema = z.object({ token: z.string().min(1), password: newPassword });

export const changePasswordSchema = z.object({ currentPassword: z.string(), newPassword });

export const linkSsoSchema = changePasswordSchema.pick({ currentPassword: true });
