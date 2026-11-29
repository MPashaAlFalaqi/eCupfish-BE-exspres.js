-- CreateTable
CREATE TABLE `Payment` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `orderId` INTEGER NOT NULL,
    `midtransOrderId` VARCHAR(191) NOT NULL,
    `grossAmount` INTEGER NOT NULL,
    `paymentType` VARCHAR(191) NULL,
    `transactionStatus` VARCHAR(191) NOT NULL DEFAULT 'pending',
    `status` ENUM('PENDING', 'PAID', 'FAILED', 'EXPIRED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    `snapToken` VARCHAR(191) NULL,
    `redirectUrl` TEXT NULL,
    `paidAt` DATETIME(3) NULL,
    `rawNotification` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Payment_midtransOrderId_key`(`midtransOrderId`),
    INDEX `Payment_orderId_status_idx`(`orderId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Payment` ADD CONSTRAINT `Payment_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
